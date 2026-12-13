import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { DrizzleService } from '../drizzle/drizzle.service';
import { products } from '@smart-erp/database/schema';
import * as XLSX from 'xlsx';
import { randomUUID } from 'crypto';

export interface ImportRow {
  rowNumber: number;
  errors: string[];
  data: Record<string, any>;
}

export interface ImportPreview {
  batchId: string;
  totalRows: number;
  validRows: number;
  errorRows: number;
  columns: string[];
  rows: ImportRow[];
  createdAt: string;
}

interface ImportBatch {
  tenantId: string;
  preview: ImportPreview;
  confirming: boolean;
}

@Injectable()
export class ImportService {
  private readonly batches = new Map<string, ImportBatch>();

  constructor(private readonly drizzle: DrizzleService) {}

  async previewProducts(tenantId: string, buffer: Buffer, filename: string): Promise<ImportPreview> {
    const workbook = XLSX.read(buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    if (!sheetName) throw new BadRequestException('Excel file has no sheets');

    const sheet = workbook.Sheets[sheetName];
    const jsonData = XLSX.utils.sheet_to_json<any>(sheet, { defval: '' });

    if (jsonData.length === 0) throw new BadRequestException('No data found in file');

    const rows: ImportRow[] = jsonData.map((row: any) => {
      const errors: string[] = [];
      const data: Record<string, any> = {
        name: row.name || row.Name || row.Ten || row['Tên sản phẩm'] || row['Tên'] || '',
        sku: row.sku || row.SKU || row.Ma || row['Mã'] || '',
        price: parseFloat(row.price || row.Price || row.Gia || row['Giá'] || '0') || 0,
        cost: parseFloat(row.cost || row.Cost || row.GiaVon || row['Giá vốn'] || '0') || 0,
        stock: parseInt(row.stock || row.Stock || row.Ton || row['Tồn kho'] || '0', 10) || 0,
        unit: row.unit || row.Unit || row.DonVi || row['Đơn vị'] || 'piece',
        category: row.category || row.Category || row.DanhMuc || row['Danh mục'] || '',
        description: row.description || row.Description || row.MoTa || row['Mô tả'] || '',
        minStock: parseInt(row.minStock || row.MinStock || row.TonToiThieu || row['Tồn tối thiểu'] || '0', 10) || 0,
        barcode: row.barcode || row.Barcode || row.MaVach || row['Mã vạch'] || '',
      };

      if (!data.name) errors.push('Missing product name');
      if (!data.sku) errors.push('Missing SKU');
      if (data.price <= 0) errors.push('Price must be > 0');

      // SheetJS keeps the zero-based worksheet row even when it skips blank rows.
      return { rowNumber: row.__rowNum__ + 1, errors, data };
    });

    const validRows = rows.filter(r => r.errors.length === 0);
    const errorRows = rows.filter(r => r.errors.length > 0);
    const firstRowBySku = new Map<string, number>();
    for (const row of validRows) {
      const sku = String(row.data.sku);
      const firstRow = firstRowBySku.get(sku);
      if (firstRow !== undefined) {
        throw new ConflictException(`Duplicate SKU in import batch (rows ${firstRow} and ${row.rowNumber})`);
      }
      firstRowBySku.set(sku, row.rowNumber);
    }

    const preview: ImportPreview = {
      batchId: randomUUID(),
      totalRows: rows.length,
      validRows: validRows.length,
      errorRows: errorRows.length,
      columns: Object.keys(jsonData[0] || {}),
      rows,
      createdAt: new Date().toISOString(),
    };

    this.batches.set(preview.batchId, { tenantId, preview, confirming: false });
    return preview;
  }

  async confirmImport(tenantId: string, batchId: string): Promise<{ imported: number; errors: number }> {
    const batch = this.batches.get(batchId);
    if (!batch || batch.tenantId !== tenantId) {
      throw new BadRequestException('Batch not found or expired');
    }
    if (batch.confirming) throw new ConflictException('Import batch is already being confirmed');

    const { preview } = batch;
    const validRows = preview.rows.filter(r => r.errors.length === 0);
    batch.confirming = true;
    try {
      if (validRows.length > 0) {
        await this.drizzle.db.transaction(async (tx) => {
          for (const row of validRows) {
            const inserted = await tx
              .insert(products)
              .values({
                tenantId,
                name: row.data.name,
                sku: String(row.data.sku),
                price: row.data.price.toString(),
                cost: row.data.cost?.toString() || '0',
                stock: row.data.stock,
                unit: row.data.unit,
                category: row.data.category || null,
                description: row.data.description || null,
                minStock: row.data.minStock,
                isActive: true,
              })
              .onConflictDoNothing({ target: products.sku })
              .returning({ id: products.id });

            if (inserted.length === 0) {
              throw new ConflictException('One or more import SKUs are unavailable');
            }
          }
        });
      }

      this.batches.delete(batchId);
      return { imported: validRows.length, errors: preview.errorRows };
    } finally {
      batch.confirming = false;
    }
  }

  getPreview(tenantId: string, batchId: string): ImportPreview | undefined {
    const batch = this.batches.get(batchId);
    if (!batch || batch.tenantId !== tenantId) return undefined;
    return batch.preview;
  }
}
