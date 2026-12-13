import * as assert from 'node:assert/strict';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { products } from '@smart-erp/database/schema';
import * as XLSX from 'xlsx';
import type { DrizzleService } from '../drizzle/drizzle.service';
import { ImportService } from '../import/import.service';

jest.mock('../drizzle/drizzle.service', () => ({ DrizzleService: class {} }));
jest.mock('@smart-erp/database/schema', () => ({ products: { sku: 'sku', id: 'id' } }));

type Product = Pick<
  typeof products.$inferInsert,
  'tenantId' | 'name' | 'sku' | 'price' | 'stock' | 'unit'
>;

const TENANT = 'tenant-1';
const OTHER_TENANT = 'tenant-2';

const variants = [
  { sku: 'OAT-500G', name: 'Fictional Oats 500 g', price: 4.25, stock: 11, unit: 'bag' },
  { sku: 'OAT-1000G', name: 'Fictional Oats 1 kg', price: 7.8, stock: 8, unit: 'bag' },
  { sku: 'OAT-3X500G', name: 'Fictional Oats 3 x 500 g', price: 11.6, stock: 5, unit: 'pack' },
];
const expectedVariants = variants.map((row) => ({ ...row, tenantId: TENANT, price: String(row.price) }));

function workbook(rows: (typeof variants[number] & { version?: number })[]): Buffer {
  return workbookFromSheet(XLSX.utils.json_to_sheet(rows));
}

function workbookFromSheet(sheet: XLSX.WorkSheet): Buffer {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Products');
  return Buffer.from(XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }));
}

class ProductStore {
  readonly attempts: string[] = [];
  readonly rows: Product[] = [];
  transactions = 0;
  failAt?: number;
  pauseFirstWrite?: Promise<void>;

  constructor(rows: Product[] = []) {
    this.rows.push(...rows);
  }

  readonly db = {
    ...this.writer(this.rows),
    transaction: async (work: (tx: ReturnType<ProductStore['writer']>) => Promise<void>) => {
      this.transactions++;
      const staged = [...this.rows];
      await work(this.writer(staged));
      this.rows.splice(0, this.rows.length, ...staged);
    },
  };

  service(): ImportService {
    return new ImportService(this as unknown as DrizzleService);
  }

  private writer(rows: Product[]) {
    return {
      insert: (table: typeof products) => {
        assert.equal(table, products);
        return {
          values: (input: Product) => {
            const insert = async (ignoreSkuConflict: boolean) => {
              this.attempts.push(input.sku);
              if (this.attempts.length === 1 && this.pauseFirstWrite) await this.pauseFirstWrite;
              if (this.attempts.length === this.failAt) throw new Error('Synthetic second write failure');
              if (rows.some(({ sku }) => sku === input.sku)) {
                if (ignoreSkuConflict) return [];
                throw new Error('Synthetic products_sku_unique rejection');
              }
              const { tenantId, name, sku, price, stock, unit } = input;
              rows.push({ tenantId, name, sku, price, stock, unit });
              return [{ id: input.sku }];
            };
            return {
              then: (resolve: (value: { id: string }[]) => unknown, reject: (reason: unknown) => unknown) =>
                insert(false).then(resolve, reject),
              onConflictDoNothing: ({ target }: { target: typeof products.sku }) => {
                assert.equal(target, products.sku);
                return { returning: () => insert(true) };
              },
            };
          },
        };
      },
    };
  }
}

describe('ImportService SKU and transaction safeguards', () => {
  it('rejects repeated valid SKUs before offering writes', async () => {
    const store = new ProductStore();
    const duplicate = { ...variants[0], price: 4.99 };
    await assert.rejects(
      store.service().previewProducts(TENANT, workbook([variants[0], duplicate, variants[1]]), 'dup.xlsx'),
      (error: unknown) => error instanceof ConflictException && /rows 2 and 3/.test(error.message),
    );
    assert.deepEqual(store.attempts, []);
    assert.equal(store.transactions, 0);
  });

  it('uses physical worksheet row numbers when a blank row precedes the duplicate', async () => {
    const sheet = XLSX.utils.json_to_sheet([variants[0]]);
    XLSX.utils.sheet_add_json(sheet, [{ ...variants[0], price: 4.99 }], {
      origin: 'A4',
      skipHeader: true,
    });
    const store = new ProductStore();
    await assert.rejects(
      store.service().previewProducts(TENANT, workbookFromSheet(sheet), 'blank-row.xlsx'),
      (error: unknown) => error instanceof ConflictException && /rows 2 and 4/.test(error.message),
    );
    assert.deepEqual(store.attempts, []);
  });

  it('commits the three distinct variants, skipping an invalid row even if its SKU matches', async () => {
    const store = new ProductStore();
    const both = [...variants, { ...variants[0], name: '' }];
    const service = store.service();
    const preview = await service.previewProducts(TENANT, workbook(both), 'variants.xlsx');

    assert.equal(preview.errorRows, 1);
    assert.deepEqual(preview.rows[3].errors, ['Missing product name']);
    assert.deepEqual(await service.confirmImport(TENANT, preview.batchId), { imported: 3, errors: 1 });
    assert.deepEqual(store.rows, expectedVariants);
    assert.equal(store.transactions, 1);
    await assert.rejects(service.confirmImport(TENANT, preview.batchId), BadRequestException);
    assert.equal(store.attempts.length, 3);
  });

  it('rolls back on the second write failure and completes an exact retry from the retained preview', async () => {
    const store = new ProductStore();
    store.failAt = 2;
    const service = store.service();
    const preview = await service.previewProducts(TENANT, workbook(variants), 'retry.xlsx');

    await assert.rejects(service.confirmImport(TENANT, preview.batchId), /Synthetic second write failure/);
    assert.deepEqual(store.attempts, [variants[0].sku, variants[1].sku]);
    assert.deepEqual(store.rows, []);
    assert.equal(service.getPreview(TENANT, preview.batchId), preview);
    await assert.rejects(service.confirmImport(OTHER_TENANT, preview.batchId), BadRequestException);
    assert.deepEqual(await service.confirmImport(TENANT, preview.batchId), { imported: 3, errors: 0 });
    assert.deepEqual(store.rows, expectedVariants);
    assert.equal(store.transactions, 2);
  });

  it('reports a generic conflict when a global SKU is occupied and keeps prior values', async () => {
    const existing = { ...expectedVariants[1], tenantId: OTHER_TENANT };
    const store = new ProductStore([existing]);
    const service = store.service();
    const correction = { ...variants[1], version: 2, price: 8.2, stock: 99 };
    const preview = await service.previewProducts(TENANT, workbook([variants[0], correction, variants[2]]), 'collision.xlsx');
    await assert.rejects(
      service.confirmImport(TENANT, preview.batchId),
      (error: unknown) => error instanceof ConflictException && error.message === 'One or more import SKUs are unavailable',
    );
    assert.deepEqual(store.attempts, [variants[0].sku, correction.sku]);
    assert.deepEqual(store.rows, [existing]);
    await assert.rejects(service.confirmImport(TENANT, preview.batchId), ConflictException);
    assert.deepEqual(store.rows, [existing]);
  });

  it('only lets the owner tenant confirm a preview', async () => {
    const store = new ProductStore();
    const service = store.service();
    const preview = await service.previewProducts(TENANT, workbook(variants), 'owned.xlsx');
    assert.equal(service.getPreview(OTHER_TENANT, preview.batchId), undefined);
    assert.equal(service.getPreview(TENANT, preview.batchId), preview);
    await assert.rejects(service.confirmImport(OTHER_TENANT, preview.batchId), BadRequestException);
    assert.deepEqual(store.attempts, []);
    assert.deepEqual(await service.confirmImport(TENANT, preview.batchId), { imported: 3, errors: 0 });
    assert.deepEqual(store.rows, expectedVariants);
  });

  it('rejects an overlapping confirmation of the same preview while the first is pending', async () => {
    const store = new ProductStore();
    let release: () => void = () => {};
    store.pauseFirstWrite = new Promise<void>((resolve) => { release = resolve; });
    const service = store.service();
    const preview = await service.previewProducts(TENANT, workbook(variants), 'parallel.xlsx');
    const first = service.confirmImport(TENANT, preview.batchId);
    try {
      await assert.rejects(service.confirmImport(TENANT, preview.batchId), ConflictException);
      assert.equal(store.attempts.length, 1);
    } finally {
      release();
      await first.catch(() => {});
    }
    assert.deepEqual(await first, { imported: 3, errors: 0 });
    assert.deepEqual(store.rows, expectedVariants);
    assert.equal(store.transactions, 1);
  });

  it('consumes a preview with only invalid rows without opening a transaction', async () => {
    const store = new ProductStore();
    const service = store.service();
    const invalid = { ...variants[0], name: '' };
    const preview = await service.previewProducts(TENANT, workbook([invalid]), 'invalid.xlsx');
    assert.deepEqual(await service.confirmImport(TENANT, preview.batchId), { imported: 0, errors: 1 });
    assert.equal(store.transactions, 0);
    await assert.rejects(service.confirmImport(TENANT, preview.batchId), BadRequestException);
  });
});
