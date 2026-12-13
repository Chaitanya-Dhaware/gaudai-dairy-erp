/* global process */
import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const CODE_GS_PATH = path.resolve(process.cwd(), 'google-apps-script/Code.gs');
const CODE_GS_SOURCE = fs.readFileSync(CODE_GS_PATH, 'utf8');
const TEST_SECRET = '0123456789abcdef0123456789abcdef'; // 32-char test secret

function createGasSandbox({
  failOnAction = null,
  failOnSetValue = null,
  failLock = false,
  failCacheRead = false,
  failCacheWrite = false,
  failProcessedLookup = false
} = {}) {
  const propsStore = new Map([
    ['APPS_SCRIPT_SECRET', TEST_SECRET],
    ['SETUP_COMPLETED', 'true'],
    ['MASTER_DB_ID', 'master-db-1'],
    ['COLLECTION_DB_ID', 'collection-db-1'],
    ['CUSTOMER_DB_ID', 'customer-db-1'],
    ['EXPENSE_DB_ID', 'expense-db-1']
  ]);

  const cacheStore = new Map();
  const spreadsheets = new Map();

  function makeSheet(name, initialRows = []) {
    const rows = initialRows.map((r) => [...r]);
    return {
      getName: () => name,
      getLastRow: () => rows.length,
      appendRow: (row) => {
        if (failOnAction && failOnAction.sheet === name && failOnAction.shouldFail()) {
          throw new Error(`Simulated failure writing to ${name}`);
        }
        rows.push([...row]);
      },
      getDataRange: () => ({
        getValues: () => {
          if (failProcessedLookup && name === 'Processed_Events') {
            throw new Error('Simulated Processed_Events read failure');
          }
          return rows.map((r) => [...r]);
        }
      }),
      getRange: (rowNum, colNum) => ({
        setValue: (val) => {
          if (failOnSetValue && failOnSetValue.sheet === name && failOnSetValue.shouldFail()) {
            throw new Error(`Simulated setValue failure on ${name}`);
          }
          while (rows.length < rowNum) rows.push([]);
          rows[rowNum - 1][colNum - 1] = val;
        },
        setFontWeight: () => {}
      }),
      _rows: rows
    };
  }

  function makeSpreadsheet(id, initialSheets = {}) {
    const sheets = new Map();
    for (const [name, rows] of Object.entries(initialSheets)) {
      sheets.set(name, makeSheet(name, rows));
    }
    return {
      getId: () => id,
      getSheetByName: (name) => sheets.get(name) || null,
      insertSheet: (name) => {
        const s = makeSheet(name, []);
        sheets.set(name, s);
        return s;
      },
      getSheets: () => Array.from(sheets.values()),
      deleteSheet: (sheet) => sheets.delete(sheet.getName()),
      _sheets: sheets
    };
  }

  spreadsheets.set(
    'master-db-1',
    makeSpreadsheet('master-db-1', {
      Settings: [['key', 'value'], ['baseRate', '8.5']],
      Error_Logs: [['timestamp', 'message']],
      Processed_Events: [['event_id', 'gas_action', 'aggregate_id', 'processed_at', 'response_json', 'request_hash']]
    })
  );
  spreadsheets.set(
    'collection-db-1',
    makeSpreadsheet('collection-db-1', {
      Farmers: [
        ['farmer_id', 'name', 'mobile', 'address', 'milk_type', 'current_due', 'created_at', 'payment_status'],
        ['F-01', 'Ramesh', '9876543210', 'Pune', 'Cow', 0, '2026-12-01T00:00:00.000Z', '✅ Paid']
      ],
      Milk_Collections: [
        ['entry_id', 'farmer_name', 'farmer_id', 'date', 'milk_type', 'quantity', 'fat', 'snf', 'calculated_rate', 'total_amount', 'paid_amount', 'due_amount', 'status', 'timestamp']
      ],
      Payments: [['payment_id', 'farmer_id', 'farmer_name', 'amount', 'date', 'notes', 'timestamp']]
    })
  );
  spreadsheets.set(
    'customer-db-1',
    makeSpreadsheet('customer-db-1', {
      Customers: [
        ['customer_id', 'shop_name', 'owner_name', 'mobile', 'address', 'current_due', 'created_at'],
        ['c-01', 'Sai Dairy', 'Suresh', '9123456780', 'Satara', 500, '2026-12-01T00:00:00.000Z']
      ],
      Products: [
        ['product_id', 'product_name', 'category', 'unit_price', 'status', 'updated_at'],
        ['P001', 'Milk Packet 500ml', 'Milk', 30, 'Active', '2026-12-01T00:00:00.000Z']
      ],
      Sales: [
        ['bill_id', 'customer_id', 'customer_name', 'date', 'total_amount', 'paid_amount', 'due_amount', 'status', 'timestamp'],
        ['B100', 'c-01', 'Sai Dairy', '2026-12-10', 500, 0, 500, 'Pending', '2026-12-10T10:00:00.000Z']
      ],
      Payments: [['payment_id', 'customer_id', 'customer_name', 'amount', 'date', 'timestamp']],
      Refunds: [['refund_id', 'payment_id', 'customer_id', 'amount', 'refund_method', 'external_reference', 'status', 'confirmed_at', 'notes']]
    })
  );
  spreadsheets.set(
    'expense-db-1',
    makeSpreadsheet('expense-db-1', {
      Expenses: [['expense_id', 'date', 'reason', 'amount', 'category', 'payment_method', 'notes', 'timestamp']]
    })
  );

  let lockHeld = false;

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    parseInt,
    parseFloat,
    isNaN,
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (propsStore.has(k) ? propsStore.get(k) : null),
        setProperty: (k, v) => propsStore.set(k, String(v)),
        deleteProperty: (k) => propsStore.delete(k)
      })
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => {
          if (failCacheRead) throw new Error('Simulated cache read error');
          return cacheStore.has(k) ? cacheStore.get(k) : null;
        },
        put: (k, v) => {
          if (failCacheWrite) throw new Error('Simulated cache write error');
          cacheStore.set(k, String(v));
        }
      })
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => {
          if (failLock || lockHeld) return false;
          lockHeld = true;
          return true;
        },
        releaseLock: () => {
          lockHeld = false;
        }
      })
    },
    SpreadsheetApp: {
      openById: (id) => {
        if (!spreadsheets.has(id)) throw new Error(`Unknown spreadsheet: ${id}`);
        return spreadsheets.get(id);
      },
      create: (name) => {
        const id = `created-${name}`;
        const ss = makeSpreadsheet(id, {});
        spreadsheets.set(id, ss);
        return ss;
      }
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (text) => ({
        setMimeType: () => ({
          getContent: () => text
        })
      })
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      computeDigest: (_alg, str) => Array.from(crypto.createHash('sha256').update(String(str)).digest()),
      formatDate: (d) => new Date(d).toISOString().split('T')[0]
    },
    Session: {
      getScriptTimeZone: () => 'Asia/Kolkata'
    },
    UrlFetchApp: {
      fetch: () => ({ getResponseCode: () => 200, getContentText: () => '{}' })
    },
    Logger: { log: () => {} }
  };

  vm.createContext(sandbox);
  vm.runInContext(CODE_GS_SOURCE, sandbox);

  function invokeDoPost(body) {
    const out = sandbox.doPost({
      postData: {
        contents: JSON.stringify({ secret: TEST_SECRET, ...body })
      }
    });
    return JSON.parse(out.getContent());
  }

  return { sandbox, invokeDoPost, spreadsheets, cacheStore };
}

describe('Phase 4 Milestone 2: Google Apps Script Idempotency & Handlers', () => {
  it('processes a first-time event, records Processed_Events, and deduplicates repeat event_id', () => {
    const { invokeDoPost, spreadsheets } = createGasSandbox();

    const first = invokeDoPost({
      action: 'addMilkCollection',
      event_id: 'EVT-000001',
      entry_id: 'C-101',
      farmer_id: 'F-01',
      date: '2026-12-13',
      milk_type: 'Cow',
      quantity: 10,
      fat: 4,
      calculated_rate: 34,
      total_amount: 340,
      paid_amount: 100
    });

    expect(first.success).toBe(true);
    expect(first.deduplicated).toBe(false);
    expect(first.event_id).toBe('EVT-000001');

    const collectionsRows = spreadsheets.get('collection-db-1').getSheetByName('Milk_Collections')._rows;
    const processedRows = spreadsheets.get('master-db-1').getSheetByName('Processed_Events')._rows;
    expect(collectionsRows.length).toBe(2); // header + 1
    expect(processedRows.length).toBe(2); // header + 1
    expect(processedRows[1][0]).toBe('EVT-000001');
    expect(processedRows[1][1]).toBe('addMilkCollection');

    // Duplicate retry (e.g. after ambiguous HTTP timeout)
    const retry = invokeDoPost({
      action: 'addMilkCollection',
      event_id: 'EVT-000001',
      entry_id: 'C-101',
      farmer_id: 'F-01',
      date: '2026-12-13',
      milk_type: 'Cow',
      quantity: 10,
      fat: 4,
      calculated_rate: 34,
      total_amount: 340,
      paid_amount: 100
    });

    expect(retry.success).toBe(true);
    expect(retry.deduplicated).toBe(true);
    expect(retry.event_id).toBe('EVT-000001');
    expect(collectionsRows.length).toBe(2); // still 1 data row!
    expect(processedRows.length).toBe(2); // still 1 processed row!
  });

  it('returns retryable lock error on concurrent lock contention without marking Processed_Events', () => {
    const { invokeDoPost, spreadsheets } = createGasSandbox({ failLock: true });

    const res = invokeDoPost({
      action: 'addSale',
      event_id: 'EVT-000002',
      bill_id: 'B-200',
      customer_id: 'c-01',
      date: '2026-12-13',
      total_amount: 300,
      paid_amount: 300,
      due_amount: 0
    });

    expect(res.success).toBe(false);
    expect(res.retryable).toBe(true);
    expect(res.deduplicated).toBe(false);
    expect(spreadsheets.get('master-db-1').getSheetByName('Processed_Events')._rows.length).toBe(1);
    expect(spreadsheets.get('customer-db-1').getSheetByName('Sales')._rows.length).toBe(2);
  });

  it('does not mark event processed when handler fails, and succeeds cleanly on retry', () => {
    let shouldFail = true;
    const { invokeDoPost, spreadsheets } = createGasSandbox({
      failOnAction: { sheet: 'Expenses', shouldFail: () => shouldFail }
    });

    const failed = invokeDoPost({
      action: 'addExpense',
      event_id: 'EVT-000003',
      expense_id: 'EXP-1',
      date: '2026-12-13',
      reason: 'Diesel',
      amount: 500,
      category: 'Transport'
    });

    expect(failed.success).toBe(false);
    expect(failed.deduplicated).toBe(false);
    expect(spreadsheets.get('master-db-1').getSheetByName('Processed_Events')._rows.length).toBe(1);

    // Retry after transient failure resolves
    shouldFail = false;
    const retried = invokeDoPost({
      action: 'addExpense',
      event_id: 'EVT-000003',
      expense_id: 'EXP-1',
      date: '2026-12-13',
      reason: 'Diesel',
      amount: 500,
      category: 'Transport'
    });

    expect(retried.success).toBe(true);
    expect(retried.deduplicated).toBe(false);
    expect(spreadsheets.get('expense-db-1').getSheetByName('Expenses')._rows.length).toBe(2);
    expect(spreadsheets.get('master-db-1').getSheetByName('Processed_Events')._rows.length).toBe(2);
  });

  it('handles ambiguous timeout after commit via CacheService + Processed_Events fallback', () => {
    const { invokeDoPost, spreadsheets, cacheStore } = createGasSandbox();

    // First call commits to Sheets, but simulate caller timing out before reading response
    const committed = invokeDoPost({
      action: 'recordPayment',
      event_id: 'EVT-000004',
      customer_id: 'c-01',
      amount: 200,
      payment_id: 'PAY-1'
    });
    expect(committed.success).toBe(true);
    expect(spreadsheets.get('customer-db-1').getSheetByName('Payments')._rows.length).toBe(2);

    // Clear ScriptCache to force Processed_Events sheet fallback (e.g. >6h later)
    cacheStore.clear();

    const retry = invokeDoPost({
      action: 'recordPayment',
      event_id: 'EVT-000004',
      customer_id: 'c-01',
      amount: 200,
      payment_id: 'PAY-1'
    });

    expect(retry.success).toBe(true);
    expect(retry.deduplicated).toBe(true);
    expect(spreadsheets.get('customer-db-1').getSheetByName('Payments')._rows.length).toBe(2);
  });

  it('supports recordRefund, updateFarmer, updateCustomer, and existing legacy actions without event_id', () => {
    const { invokeDoPost, spreadsheets } = createGasSandbox();

    const refundRes = invokeDoPost({
      action: 'recordRefund',
      event_id: 'EVT-000005',
      refund_id: 'REF-000001',
      payment_id: 'PAY-1',
      customer_id: 'c-01',
      amount: 150,
      refund_method: 'UPI',
      external_reference: 'UTR123456',
      status: 'Refunded'
    });
    expect(refundRes.success).toBe(true);
    expect(refundRes.deduplicated).toBe(false);
    const refundRows = spreadsheets.get('customer-db-1').getSheetByName('Refunds')._rows;
    expect(refundRows.length).toBe(2);
    expect(refundRows[1][0]).toBe('REF-000001');
    expect(refundRows[1][3]).toBe(150);

    // Duplicate recordRefund (same payload) does not append second row
    const refundDup = invokeDoPost({
      action: 'recordRefund',
      event_id: 'EVT-000005',
      refund_id: 'REF-000001',
      payment_id: 'PAY-1',
      customer_id: 'c-01',
      amount: 150,
      refund_method: 'UPI',
      external_reference: 'UTR123456',
      status: 'Refunded'
    });
    expect(refundDup.deduplicated).toBe(true);
    expect(refundRows.length).toBe(2);

    // updateFarmer & updateCustomer
    const fUpd = invokeDoPost({
      action: 'updateFarmer',
      event_id: 'EVT-000006',
      farmer_id: 'F-01',
      name: 'Ramesh Patil',
      milk_type: 'Buffalo'
    });
    expect(fUpd.success).toBe(true);
    expect(spreadsheets.get('collection-db-1').getSheetByName('Farmers')._rows[1][1]).toBe('Ramesh Patil');

    const cUpd = invokeDoPost({
      action: 'updateCustomer',
      event_id: 'EVT-000007',
      customer_id: 'c-01',
      shop_name: 'Sai Super Dairy'
    });
    expect(cUpd.success).toBe(true);
    expect(spreadsheets.get('customer-db-1').getSheetByName('Customers')._rows[1][1]).toBe('Sai Super Dairy');

    // Legacy call without event_id still succeeds normally
    const legacy = invokeDoPost({
      action: 'addProduct',
      product_id: 'P002',
      product_name: 'Paneer 200g',
      category: 'Paneer',
      unit_price: 90
    });
    expect(legacy.success).toBe(true);
    expect(legacy.deduplicated).toBeUndefined();
    expect(spreadsheets.get('customer-db-1').getSheetByName('Products')._rows.length).toBe(3);
  });

  it('recovers from crash after business-row write but before Processed_Events write without duplicating rows (collection, sale, refund)', () => {
    let failProcessedWrite = true;
    const { invokeDoPost, spreadsheets } = createGasSandbox({
      failOnAction: { sheet: 'Processed_Events', shouldFail: () => failProcessedWrite }
    });

    // 1. Milk collection: business row succeeds, Processed_Events write crashes
    const colCrash = invokeDoPost({
      action: 'addMilkCollection',
      event_id: 'EVT-CRASH-1',
      entry_id: 'C-CRASH-1',
      farmer_id: 'F-01',
      date: '2026-12-13',
      milk_type: 'Cow',
      quantity: 12,
      fat: 4,
      calculated_rate: 34,
      total_amount: 408,
      paid_amount: 0
    });
    expect(colCrash.success).toBe(false);
    expect(colCrash.retryable).toBe(true);
    expect(spreadsheets.get('collection-db-1').getSheetByName('Milk_Collections')._rows.length).toBe(2);
    expect(spreadsheets.get('master-db-1').getSheetByName('Processed_Events')._rows.length).toBe(1);

    // Retry after crash: Processed_Events write now succeeds, no duplicate collection row!
    failProcessedWrite = false;
    const colRetry = invokeDoPost({
      action: 'addMilkCollection',
      event_id: 'EVT-CRASH-1',
      entry_id: 'C-CRASH-1',
      farmer_id: 'F-01',
      date: '2026-12-13',
      milk_type: 'Cow',
      quantity: 12,
      fat: 4,
      calculated_rate: 34,
      total_amount: 408,
      paid_amount: 0
    });
    expect(colRetry.success).toBe(true);
    expect(colRetry.recovered).toBe(true);
    expect(spreadsheets.get('collection-db-1').getSheetByName('Milk_Collections')._rows.length).toBe(2);
    expect(spreadsheets.get('master-db-1').getSheetByName('Processed_Events')._rows.length).toBe(2);

    // 2. Sale: business row succeeds, Processed_Events write crashes -> retry recovers with 0 duplicate sales or due inflation
    failProcessedWrite = true;
    const saleCrash = invokeDoPost({
      action: 'addSale',
      event_id: 'EVT-CRASH-2',
      bill_id: 'B-CRASH-2',
      customer_id: 'c-01',
      date: '2026-12-13',
      total_amount: 250,
      paid_amount: 50,
      due_amount: 200
    });
    expect(saleCrash.success).toBe(false);
    expect(saleCrash.retryable).toBe(true);
    const custDueAfterCrash = spreadsheets.get('customer-db-1').getSheetByName('Customers')._rows[1][5];
    expect(custDueAfterCrash).toBe(700); // 500 + 200

    failProcessedWrite = false;
    const saleRetry = invokeDoPost({
      action: 'addSale',
      event_id: 'EVT-CRASH-2',
      bill_id: 'B-CRASH-2',
      customer_id: 'c-01',
      date: '2026-12-13',
      total_amount: 250,
      paid_amount: 50,
      due_amount: 200
    });
    expect(saleRetry.success).toBe(true);
    expect(saleRetry.recovered).toBe(true);
    expect(spreadsheets.get('customer-db-1').getSheetByName('Sales')._rows.length).toBe(3); // initial B100 + B-CRASH-2
    expect(spreadsheets.get('customer-db-1').getSheetByName('Customers')._rows[1][5]).toBe(700); // NOT 900!

    // 3. Refund: business row succeeds, Processed_Events write crashes -> retry recovers
    failProcessedWrite = true;
    const refCrash = invokeDoPost({
      action: 'recordRefund',
      event_id: 'EVT-CRASH-3',
      refund_id: 'REF-CRASH-3',
      payment_id: 'PAY-1',
      customer_id: 'c-01',
      amount: 75
    });
    expect(refCrash.success).toBe(false);
    expect(refCrash.retryable).toBe(true);

    failProcessedWrite = false;
    const refRetry = invokeDoPost({
      action: 'recordRefund',
      event_id: 'EVT-CRASH-3',
      refund_id: 'REF-CRASH-3',
      payment_id: 'PAY-1',
      customer_id: 'c-01',
      amount: 75
    });
    expect(refRetry.success).toBe(true);
    expect(refRetry.recovered).toBe(true);
    expect(spreadsheets.get('customer-db-1').getSheetByName('Refunds')._rows.length).toBe(2);
  });

  it('rejects reusing the same event_id with a different payload or different gasAction', () => {
    const { invokeDoPost, spreadsheets } = createGasSandbox();

    const first = invokeDoPost({
      action: 'addSale',
      event_id: 'EVT-CONFLICT-1',
      bill_id: 'B-901',
      customer_id: 'c-01',
      date: '2026-12-13',
      total_amount: 100,
      paid_amount: 100,
      due_amount: 0
    });
    expect(first.success).toBe(true);

    // Same event_id, different payload amount
    const diffPayload = invokeDoPost({
      action: 'addSale',
      event_id: 'EVT-CONFLICT-1',
      bill_id: 'B-901',
      customer_id: 'c-01',
      date: '2026-12-13',
      total_amount: 999,
      paid_amount: 0,
      due_amount: 999
    });
    expect(diffPayload.success).toBe(false);
    expect(diffPayload.retryable).toBe(false);
    expect(diffPayload.error).toContain('Idempotency conflict');

    // Same event_id, different action
    const diffAction = invokeDoPost({
      action: 'addMilkCollection',
      event_id: 'EVT-CONFLICT-1',
      entry_id: 'C-901',
      farmer_id: 'F-01',
      quantity: 5,
      fat: 4
    });
    expect(diffAction.success).toBe(false);
    expect(diffAction.retryable).toBe(false);
    expect(spreadsheets.get('customer-db-1').getSheetByName('Sales')._rows.length).toBe(3);
  });

  it('tolerates CacheService read/write failures and fails closed on Processed_Events lookup failure', () => {
    const cacheBroken = createGasSandbox({ failCacheRead: true, failCacheWrite: true });

    const first = cacheBroken.invokeDoPost({
      action: 'addMilkCollection',
      event_id: 'EVT-CACHE-1',
      entry_id: 'C-CACHE-1',
      farmer_id: 'F-01',
      date: '2026-12-13',
      milk_type: 'Cow',
      quantity: 8,
      fat: 4,
      calculated_rate: 34,
      total_amount: 272,
      paid_amount: 0
    });
    expect(first.success).toBe(true);
    expect(first.deduplicated).toBe(false);

    const dup = cacheBroken.invokeDoPost({
      action: 'addMilkCollection',
      event_id: 'EVT-CACHE-1',
      entry_id: 'C-CACHE-1',
      farmer_id: 'F-01',
      date: '2026-12-13',
      milk_type: 'Cow',
      quantity: 8,
      fat: 4,
      calculated_rate: 34,
      total_amount: 272,
      paid_amount: 0
    });
    expect(dup.success).toBe(true);
    expect(dup.deduplicated).toBe(true);
    expect(cacheBroken.spreadsheets.get('collection-db-1').getSheetByName('Milk_Collections')._rows.length).toBe(2);

    // Processed_Events lookup failure fails closed without writing business row
    const lookupBroken = createGasSandbox({ failProcessedLookup: true });
    const blocked = lookupBroken.invokeDoPost({
      action: 'addSale',
      event_id: 'EVT-LOOKUP-FAIL',
      bill_id: 'B-FAIL-1',
      customer_id: 'c-01',
      date: '2026-12-13',
      total_amount: 100,
      paid_amount: 100,
      due_amount: 0
    });
    expect(blocked.success).toBe(false);
    expect(blocked.retryable).toBe(true);
    expect(lookupBroken.spreadsheets.get('customer-db-1').getSheetByName('Sales')._rows.length).toBe(2);
  });

  it('recovers addSale when crashing after Sales row creation (before Customers.current_due) and before Processed_Events', () => {
    let failCustDue = true;
    let failProcessed = false;
    const { invokeDoPost, spreadsheets } = createGasSandbox({
      failOnSetValue: { sheet: 'Customers', shouldFail: () => failCustDue },
      failOnAction: { sheet: 'Processed_Events', shouldFail: () => failProcessed }
    });

    // Crash 1: Sales row appended, Customers.current_due throws
    const crash1 = invokeDoPost({
      action: 'addSale',
      event_id: 'EVT-SALE-REC-1',
      bill_id: 'B-REC-1',
      customer_id: 'c-01',
      date: '2026-12-13',
      total_amount: 250,
      paid_amount: 50,
      due_amount: 200
    });
    expect(crash1.success).toBe(false);
    expect(crash1.retryable).toBe(true);
    expect(spreadsheets.get('customer-db-1').getSheetByName('Sales')._rows.length).toBe(3); // B100 + B-REC-1
    expect(spreadsheets.get('customer-db-1').getSheetByName('Customers')._rows[1][5]).toBe(500); // not updated yet!

    // Crash 2: Customers.current_due succeeds, Processed_Events crashes
    failCustDue = false;
    failProcessed = true;
    const crash2 = invokeDoPost({
      action: 'addSale',
      event_id: 'EVT-SALE-REC-1',
      bill_id: 'B-REC-1',
      customer_id: 'c-01',
      date: '2026-12-13',
      total_amount: 250,
      paid_amount: 50,
      due_amount: 200
    });
    expect(crash2.success).toBe(false);
    expect(crash2.retryable).toBe(true);
    expect(spreadsheets.get('customer-db-1').getSheetByName('Sales')._rows.length).toBe(3); // still 1 new bill!
    expect(spreadsheets.get('customer-db-1').getSheetByName('Customers')._rows[1][5]).toBe(700); // 500 + 200!

    // Retry 3: Completes cleanly without double-incrementing current_due
    failProcessed = false;
    const ok = invokeDoPost({
      action: 'addSale',
      event_id: 'EVT-SALE-REC-1',
      bill_id: 'B-REC-1',
      customer_id: 'c-01',
      date: '2026-12-13',
      total_amount: 250,
      paid_amount: 50,
      due_amount: 200
    });
    expect(ok.success).toBe(true);
    expect(ok.recovered).toBe(true);
    expect(spreadsheets.get('customer-db-1').getSheetByName('Sales')._rows.length).toBe(3);
    expect(spreadsheets.get('customer-db-1').getSheetByName('Customers')._rows[1][5]).toBe(700); // still 700!
  });

  it('recovers addMilkCollection when crashing before daily-sheet sync and farmer balance update', () => {
    let failFarmerDue = true;
    const { sandbox, invokeDoPost, spreadsheets } = createGasSandbox({
      failOnSetValue: { sheet: 'Farmers', shouldFail: () => failFarmerDue }
    });

    let dailySyncCalls = 0;
    let failDailySync = true;
    sandbox.syncCollectionToDaily = () => {
      if (failDailySync) throw new Error('Simulated crash before daily sync');
      dailySyncCalls += 1;
    };

    // Crash 1: Milk_Collections row written, daily sync & Farmers.current_due fail
    const crash = invokeDoPost({
      action: 'addMilkCollection',
      event_id: 'EVT-COL-REC-1',
      entry_id: 'C-REC-1',
      farmer_id: 'F-01',
      date: '2026-12-13',
      milk_type: 'Cow',
      quantity: 10,
      fat: 4,
      calculated_rate: 34,
      total_amount: 340,
      paid_amount: 100,
      due_amount: 240
    });
    expect(crash.success).toBe(false);
    expect(dailySyncCalls).toBe(0);
    expect(spreadsheets.get('collection-db-1').getSheetByName('Milk_Collections')._rows.length).toBe(2);
    expect(spreadsheets.get('collection-db-1').getSheetByName('Farmers')._rows[1][5]).toBe(0);

    // Retry: recovers daily sync, farmer_due, and initial payment without duplicating collection row
    failDailySync = false;
    failFarmerDue = false;
    const ok = invokeDoPost({
      action: 'addMilkCollection',
      event_id: 'EVT-COL-REC-1',
      entry_id: 'C-REC-1',
      farmer_id: 'F-01',
      date: '2026-12-13',
      milk_type: 'Cow',
      quantity: 10,
      fat: 4,
      calculated_rate: 34,
      total_amount: 340,
      paid_amount: 100,
      due_amount: 240
    });
    expect(ok.success).toBe(true);
    expect(ok.recovered).toBe(true);
    expect(dailySyncCalls).toBe(1);
    expect(spreadsheets.get('collection-db-1').getSheetByName('Milk_Collections')._rows.length).toBe(2);
    expect(spreadsheets.get('collection-db-1').getSheetByName('Farmers')._rows[1][5]).toBe(240);
    expect(spreadsheets.get('collection-db-1').getSheetByName('Payments')._rows.length).toBe(2);
  });

  it('recovers markFarmerPaid and recordPayment mid-step crashes without double balance mutations', () => {
    // 1. markFarmerPaid crash after Milk_Collections update but before Farmers.current_due
    let failFarmer = true;
    const farmerCtx = createGasSandbox({
      failOnSetValue: { sheet: 'Farmers', shouldFail: () => failFarmer }
    });
    const colSheet = farmerCtx.spreadsheets.get('collection-db-1').getSheetByName('Milk_Collections');
    colSheet._rows.push(['C-DUE-1', 'Ramesh', 'F-01', '2026-12-12', 'Cow', 10, 4, 8.5, 34, 340, 0, 340, 'Pending', '08:00 AM']);
    farmerCtx.spreadsheets.get('collection-db-1').getSheetByName('Farmers')._rows[1][5] = 340;

    const mfpCrash = farmerCtx.invokeDoPost({
      action: 'markFarmerPaid',
      event_id: 'EVT-MFP-1',
      entryId: 'C-DUE-1',
      amount: 340,
      payment_id: 'FPAY-1'
    });
    expect(mfpCrash.success).toBe(false);
    expect(colSheet._rows[1][12]).toBe('Paid');
    expect(farmerCtx.spreadsheets.get('collection-db-1').getSheetByName('Farmers')._rows[1][5]).toBe(340);

    failFarmer = false;
    const mfpOk = farmerCtx.invokeDoPost({
      action: 'markFarmerPaid',
      event_id: 'EVT-MFP-1',
      entryId: 'C-DUE-1',
      amount: 340,
      payment_id: 'FPAY-1'
    });
    expect(mfpOk.success).toBe(true);
    expect(mfpOk.recovered).toBe(true);
    expect(farmerCtx.spreadsheets.get('collection-db-1').getSheetByName('Farmers')._rows[1][5]).toBe(0);
    expect(farmerCtx.spreadsheets.get('collection-db-1').getSheetByName('Payments')._rows.length).toBe(2);

    // 2. recordPayment crash after Sales FIFO update but before Payments & Customers.current_due reconciliation
    let failPayAppend = true;
    const custCtx = createGasSandbox({
      failOnAction: { sheet: 'Payments', shouldFail: () => failPayAppend }
    });
    const rpCrash = custCtx.invokeDoPost({
      action: 'recordPayment',
      event_id: 'EVT-RP-1',
      customer_id: 'c-01',
      amount: 200,
      payment_id: 'CPAY-1'
    });
    expect(rpCrash.success).toBe(false);
    expect(custCtx.spreadsheets.get('customer-db-1').getSheetByName('Sales')._rows[1][5]).toBe(200);
    expect(custCtx.spreadsheets.get('customer-db-1').getSheetByName('Sales')._rows[1][6]).toBe(300);
    expect(custCtx.spreadsheets.get('customer-db-1').getSheetByName('Customers')._rows[1][5]).toBe(500); // not reconciled yet

    // Retry: re-applies exact planned target state (no double subtraction!), writes Payments, reconciles current_due to 300
    failPayAppend = false;
    const rpOk = custCtx.invokeDoPost({
      action: 'recordPayment',
      event_id: 'EVT-RP-1',
      customer_id: 'c-01',
      amount: 200,
      payment_id: 'CPAY-1'
    });
    expect(rpOk.success).toBe(true);
    expect(rpOk.recovered).toBe(true);
    expect(custCtx.spreadsheets.get('customer-db-1').getSheetByName('Customers')._rows[1][5]).toBe(300);
    expect(custCtx.spreadsheets.get('customer-db-1').getSheetByName('Payments')._rows.length).toBe(2);
    expect(custCtx.spreadsheets.get('customer-db-1').getSheetByName('Sales')._rows[1][5]).toBe(200);
    expect(custCtx.spreadsheets.get('customer-db-1').getSheetByName('Sales')._rows[1][6]).toBe(300);
    expect(custCtx.spreadsheets.get('customer-db-1').getSheetByName('Sales')._rows[1][7]).toBe('Partial');
    const custOps = custCtx.spreadsheets.get('customer-db-1').getSheetByName('Financial_Operations')._rows;
    expect(custOps[1][0]).toBe('CPAY-1');
    expect(custOps[1][5]).toBe('COMPLETED');
  });

  it('prevents double-mutation on crash immediately after balance update (even without PropertiesService checkpoints) and supports reconcileBalances', () => {
    // 1. Crash before financial mutation (Financial_Operations write fails in recordPayment)
    let failFinOps = true;
    const preCrashCtx = createGasSandbox({
      failOnAction: { sheet: 'Financial_Operations', shouldFail: () => failFinOps }
    });
    const preCrash = preCrashCtx.invokeDoPost({
      action: 'recordPayment',
      event_id: 'EVT-PRE-1',
      customer_id: 'c-01',
      amount: 200,
      payment_id: 'CPAY-PRE-1'
    });
    expect(preCrash.success).toBe(false);
    expect(preCrashCtx.spreadsheets.get('customer-db-1').getSheetByName('Sales')._rows[1][6]).toBe(500);

    failFinOps = false;
    const preOk = preCrashCtx.invokeDoPost({
      action: 'recordPayment',
      event_id: 'EVT-PRE-1',
      customer_id: 'c-01',
      amount: 200,
      payment_id: 'CPAY-PRE-1'
    });
    expect(preOk.success).toBe(true);
    expect(preCrashCtx.spreadsheets.get('customer-db-1').getSheetByName('Customers')._rows[1][5]).toBe(300);

    // 2. Crash immediately AFTER Customers.current_due update in addSale (before Processed_Events), with NO PropertiesService checkpoint
    let failProcessed = true;
    const balCrashCtx = createGasSandbox({
      failOnAction: { sheet: 'Processed_Events', shouldFail: () => failProcessed }
    });
    const crashAfterBal = balCrashCtx.invokeDoPost({
      action: 'addSale',
      event_id: 'EVT-BAL-1',
      bill_id: 'B-BAL-1',
      customer_id: 'c-01',
      date: '2026-12-13',
      total_amount: 400,
      paid_amount: 100,
      due_amount: 300
    });
    expect(crashAfterBal.success).toBe(false);
    expect(balCrashCtx.spreadsheets.get('customer-db-1').getSheetByName('Customers')._rows[1][5]).toBe(800); // 500 + 300

    // Retry: reconcileCustomerDue sets exact SUM(Sales.due_amount) = 800 (NEVER 1100!)
    failProcessed = false;
    const recoveredBal = balCrashCtx.invokeDoPost({
      action: 'addSale',
      event_id: 'EVT-BAL-1',
      bill_id: 'B-BAL-1',
      customer_id: 'c-01',
      date: '2026-12-13',
      total_amount: 400,
      paid_amount: 100,
      due_amount: 300
    });
    expect(recoveredBal.success).toBe(true);
    expect(recoveredBal.recovered).toBe(true);
    expect(balCrashCtx.spreadsheets.get('customer-db-1').getSheetByName('Customers')._rows[1][5]).toBe(800);

    // Repeat after completion -> deduplicated
    const afterComplete = balCrashCtx.invokeDoPost({
      action: 'addSale',
      event_id: 'EVT-BAL-1',
      bill_id: 'B-BAL-1',
      customer_id: 'c-01',
      date: '2026-12-13',
      total_amount: 400,
      paid_amount: 100,
      due_amount: 300
    });
    expect(afterComplete.deduplicated).toBe(true);
    expect(balCrashCtx.spreadsheets.get('customer-db-1').getSheetByName('Customers')._rows[1][5]).toBe(800);

    // 3. reconcileBalances preserves opening balances / manual adjustments (reports discrepancy, never erases!)
    //    AND recovers any incomplete PLANNED Financial_Operations idempotently
    balCrashCtx.spreadsheets.get('collection-db-1').getSheetByName('Farmers')._rows[1][5] = 1500; // opening balance
    balCrashCtx.spreadsheets.get('customer-db-1').getSheetByName('Customers')._rows[1][5] = 1234; // manual adjustment
    const recRes1 = balCrashCtx.invokeDoPost({ action: 'reconcileBalances' });
    const recRes2 = balCrashCtx.invokeDoPost({ action: 'reconcileBalances' });
    expect(recRes1.success).toBe(true);
    expect(recRes1.data.discrepancies.length).toBe(2);
    expect(recRes1.data.discrepancies[0].needs_manual_review).toBe(true);
    // Repeated reconciliation produces the exact same result and never erases opening/manual balances
    expect(recRes2.data).toEqual(recRes1.data);
    expect(balCrashCtx.spreadsheets.get('collection-db-1').getSheetByName('Farmers')._rows[1][5]).toBe(1500);
    expect(balCrashCtx.spreadsheets.get('customer-db-1').getSheetByName('Customers')._rows[1][5]).toBe(1234);

    // 4. WhatsApp is NOT sent twice during recovery of addMilkCollection
    let failWaCrash = true;
    const waCtx = createGasSandbox({
      failOnAction: { sheet: 'Processed_Events', shouldFail: () => failWaCrash }
    });
    let waCalls = 0;
    waCtx.sandbox.sendWhatsAppReceipt = () => {
      waCalls += 1;
    };
    const waCrashRes = waCtx.invokeDoPost({
      action: 'addMilkCollection',
      event_id: 'EVT-WA-REC-1',
      entry_id: 'C-WA-1',
      farmer_id: 'F-01',
      date: '2026-12-13',
      milk_type: 'Cow',
      quantity: 5,
      fat: 4,
      calculated_rate: 34,
      total_amount: 170,
      paid_amount: 0,
      due_amount: 170
    });
    expect(waCrashRes.success).toBe(false);
    expect(waCalls).toBe(1);

    failWaCrash = false;
    const waRetryRes = waCtx.invokeDoPost({
      action: 'addMilkCollection',
      event_id: 'EVT-WA-REC-1',
      entry_id: 'C-WA-1',
      farmer_id: 'F-01',
      date: '2026-12-13',
      milk_type: 'Cow',
      quantity: 5,
      fat: 4,
      calculated_rate: 34,
      total_amount: 170,
      paid_amount: 0,
      due_amount: 170
    });
    expect(waRetryRes.success).toBe(true);
    expect(waRetryRes.recovered).toBe(true);
    expect(waCalls).toBe(1); // NEVER sent twice!
  });
});
