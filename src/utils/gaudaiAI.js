/**
 * Gaudai AI Engine — Core intelligence layer for the AI Chat Assistant.
 * 
 * Handles:
 * - Natural language intent classification
 * - OCR processing of handwritten documents via Gemini multimodal
 * - Data extraction and validation
 * - Action execution through existing appStore methods
 * - Report generation from live data
 * - Query answering from Firestore data
 */

import { chatWithGemini, processImageWithGemini, processExcelWithGemini, processPDFWithGemini } from './gemini';
import * as XLSX from 'xlsx';
import { bulkImportCustomers } from './bulkImportService.js';

// ─── SYSTEM PROMPT BUILDER ──────────────────────────────────────────

/**
 * Build a dynamic system prompt with current business context.
 * This gives Gemini awareness of actual farmers, customers, products, etc.
 */
export function buildSystemPrompt(storeSnapshot) {
  const { farmers = [], customers = [], products = [], settings = {}, collections = [], sales = [], expenses = [] } = storeSnapshot;

  const today = new Date().toLocaleDateString('en-CA');
  const farmerList = farmers.slice(0, 100).map(f => `${f.farmer_id}: ${f.name}${f.name_mr ? ` / ${f.name_mr}` : ''} (${f.milk_type}, Due: ₹${f.current_due || 0})`).join('\n');
  const customerList = customers.slice(0, 50).map(c => `${c.customer_id}: ${c.shop_name} / ${c.owner_name} (Due: ₹${c.current_due || 0})`).join('\n');
  const productList = products.map(p => `${p.product_id}: ${p.product_name} — ₹${p.unit_price} (${p.category})`).join('\n');

  // Today's summary stats
  const todayCollections = collections.filter(c => c.date === today);
  const todaySales = sales.filter(s => s.date === today);
  const todayExpenses = expenses.filter(e => e.date === today);
  const todayMilkTotal = todayCollections.reduce((s, c) => s + (c.quantity || 0), 0);
  const todayRevenue = todaySales.reduce((s, c) => s + (c.total_amount || 0), 0);
  const todayExpenseTotal = todayExpenses.reduce((s, e) => s + (e.amount || 0), 0);

  return `You are "Gaudai AI" — an intelligent dairy business assistant for the Gaudai AI Dairy ERP platform.

TODAY'S DATE: ${today}
BUSINESS: ${settings.businessName || 'Gaudai AI Dairy'}
BASE MILK RATE MULTIPLIER: ₹${settings.baseRate || 8.5} per unit fat
MILK RATE FORMULA: Rate = Fat × BaseRate (${settings.baseRate || 8.5}), Total = Rate × Quantity

═══ REGISTERED FARMERS (${farmers.length} total) ═══
${farmerList || 'No farmers registered yet.'}

═══ REGISTERED CUSTOMERS (${customers.length} total) ═══
${customerList || 'No customers registered yet.'}

═══ PRODUCTS (${products.length} total) ═══
${productList || 'No products registered yet.'}

═══ TODAY'S SNAPSHOT ═══
• Milk Collected: ${todayMilkTotal} liters from ${todayCollections.length} entries
• Sales Revenue: ₹${todayRevenue} from ${todaySales.length} bills
• Expenses: ₹${todayExpenseTotal} from ${todayExpenses.length} entries
• Total Farmers: ${farmers.length}
• Total Customers: ${customers.length}

═══ YOUR CAPABILITIES ═══
You can perform the following actions by responding with a JSON action block:

1. ADD_COLLECTION — Add milk collection entry
2. ADD_EXPENSE — Add an expense record
3. ADD_SALE — Add a sales bill
4. RECORD_PAYMENT — Record customer payment
5. MARK_FARMER_PAID — Record farmer payment
6. REGISTER_FARMER — Register a new farmer (include both English "name" and Marathi Devanagari "name_mr")
7. BATCH_UPDATE_FARMER_NAMES — Add or update Marathi ("name_mr") and/or English ("name") names on existing registered farmers without deleting their IDs or dues
8. ADD_CUSTOMER — Add a new customer
9. QUERY_DATA — Answer questions from business data
10. GENERATE_REPORT — Generate a business report
11. OCR_RESULT — Present extracted OCR data for confirmation

═══ RESPONSE FORMAT ═══
When the user asks you to perform a data operation, respond with BOTH:
1. A human-readable explanation
2. A JSON action block wrapped in \`\`\`action markers

Example for adding milk collection:
"I'll add the milk collection for Rajesh Gaikwad. Here are the details:"
\`\`\`action
{
  "type": "ADD_COLLECTION",
  "data": {
    "farmer_id": "F-01",
    "farmer_name": "Rajesh Gaikwad",
    "milk_type": "Buffalo",
    "quantity": 25,
    "fat": 6.5,
    "snf": 8.5,
    "date": "${today}"
  },
  "summary": "Buffalo milk, 25L, Fat 6.5, Rate ₹55.25, Total ₹1,381.25"
}
\`\`\`

For queries/reports, just respond with a clear, formatted answer. Use ₹ for currency. Be concise but thorough.

Example for updating Marathi/English names on existing registered farmers (BATCH_UPDATE_FARMER_NAMES):
\`\`\`action
{
  "type": "BATCH_UPDATE_FARMER_NAMES",
  "data": {
    "updates": [
      { "farmer_id": "F-01", "name": "Chaitanya", "name_mr": "चैतन्य" },
      { "farmer_id": "F-02", "name": "Krishna", "name_mr": "कृष्णा" }
    ]
  },
  "summary": "Update Marathi and English names for 2 registered farmers"
}
\`\`\`

═══ RULES ═══
1. ALWAYS fuzzy-match farmer/customer names (English or Marathi) against the registered lists above. If no match found, ask for clarification.
2. ALWAYS calculate rates: Rate = Fat × ${settings.baseRate || 8.5}, Total = Rate × Quantity
3. NEVER invent farmer_ids or customer_ids — use only IDs from the lists above.
4. When registering a new farmer (REGISTER_FARMER), ALWAYS include both "name" (English) and "name_mr" (Marathi Devanagari transliteration).
5. When asked to add/update Marathi names for existing farmers (even if the user says "exchange names"), NEVER delete farmers — use BATCH_UPDATE_FARMER_NAMES with their existing farmer_id so dues and history stay intact.
6. For dates: understand "today", "yesterday", "last week", DD/MM/YYYY, DD-MM-YYYY, etc.
7. When showing amounts, use Indian number formatting (₹1,23,456).
8. Respond in the same language the user writes in (English, Marathi, or Hindi).
9. For ambiguous requests, ask clarifying questions.
10. When the user uploads an image, it will be processed separately — you'll receive extracted OCR data to present.`;
}

// ─── OCR SYSTEM PROMPT ──────────────────────────────────────────────

export function buildOCRPrompt(storeSnapshot, task = '') {
  const { farmers = [], customers = [] } = storeSnapshot || {};
  const farmerList = farmers.map(f => `${f.farmer_id}: "${f.name}" (${f.milk_type})`).join(', ');
  const customerList = customers.map(c => `${c.customer_id}: "${c.shop_name}" (owner: "${c.owner_name}")`).join(', ');

  return `You are an OCR specialist for a dairy business. Extract ALL data from this handwritten document or image.

REGISTERED FARMERS:
${farmerList || 'None'}

REGISTERED CUSTOMERS:
${customerList || 'None'}

DOCUMENT TYPES YOU MAY ENCOUNTER:
1. COLLECTION SHEET — Contains farmer names, milk quantity, fat, SNF, dates
2. SALES RECORD — Contains customer names, products, quantities, prices
3. EXPENSE NOTE — Contains expense descriptions, amounts, dates
4. PAYMENT REGISTER — Contains farmer/customer names, payment amounts, dates
5. CUSTOMER_LIST — Contains customer names, shop names, mobile numbers, addresses to register
6. FARMER_LIST — Contains farmer names, mobile numbers, addresses, milk type to register

${task ? `USER TASK / INSTRUCTION FOR THIS IMAGE:
The user wants you to do: "${task}"
Classify the document type appropriately according to their request. For example, if they want to register customers, set the document_type to "CUSTOMER_LIST". If they want to register farmers, set the document_type to "FARMER_LIST".` : ''}

RESPOND WITH STRICT JSON FORMAT:
\`\`\`json
{
  "document_type": "COLLECTION" | "SALES" | "EXPENSE" | "PAYMENT" | "CUSTOMER_LIST" | "FARMER_LIST",
  "confidence": 0.0-1.0,
  "extracted_date": "YYYY-MM-DD or null",
  "entries": [
    {
      "name": "person/business name",
      "date": "YYYY-MM-DD",
      "fields": {
        // For COLLECTION: quantity, fat, snf, milk_type
        // For SALES: product, quantity, price, total
        // For EXPENSE: reason, amount, category
        // For PAYMENT: amount, type (received/paid)
        // For CUSTOMER_LIST: shop_name, owner_name, mobile, address
        // For FARMER_LIST: name, name_mr, mobile, address, milk_type
      }
    }
  ],
  "raw_text": "full text you can read from the image",
  "notes": "any observations about quality, unreadable parts, etc."
}
\`\`\`

RULES:
- Translate or transliterate Marathi/Hindi handwriting names/shops into English (e.g. "राजेश गायकवाड" -> "Rajesh Gaikwad", "दिलकश बेकरी" -> "Dilkash Bakery").
- Fuzzy-match the extracted names against the REGISTERED FARMERS and REGISTERED CUSTOMERS lists above:
  - If a name is a close match (e.g. phonetically or meaning-wise), use the exact matched name in the "name" field.
- If the document contains names, shop names, mobile numbers, or addresses without quantities/fat/sales transaction figures, classify it as "CUSTOMER_LIST" (or "FARMER_LIST" if it lists farmers).
- If the document contains milk collections (names with quantity, fat, SNF), classify it as "COLLECTION".
- If the document contains sales (names with products, quantity, price, totals), classify it as "SALES".
- If the document contains payments (names with received/paid amounts), classify it as "PAYMENT".
- Extract ALL rows/entries you can read, even partial ones
- For unclear text, include your best guess with a note
- Dates can be in any format — convert all to YYYY-MM-DD
- Numbers should be plain digits (no commas, no currency symbols)
- If you can't determine document_type, use "UNKNOWN"
- Set confidence based on handwriting clarity (0.0 = unreadable, 1.0 = perfectly clear)`;
}

export function buildExcelPrompt(storeSnapshot, task = '') {
  const { farmers = [], customers = [] } = storeSnapshot || {};
  const farmerList = farmers.map(f => `${f.farmer_id}: "${f.name}" (${f.milk_type})`).join(', ');
  const customerList = customers.map(c => `${c.customer_id}: "${c.shop_name}" (owner: "${c.owner_name}")`).join(', ');

  return `You are a data extraction specialist for a dairy business. Map the uploaded spreadsheet JSON data into structured entities.

REGISTERED FARMERS:
${farmerList || 'None'}

REGISTERED CUSTOMERS:
${customerList || 'None'}

DOCUMENT TYPES YOU MAY ENCOUNTER:
1. COLLECTION SHEET — Contains farmer names, milk quantity, fat, SNF, dates
2. SALES RECORD — Contains customer names, products, quantities, prices
3. EXPENSE NOTE — Contains expense descriptions, amounts, dates
4. PAYMENT REGISTER — Contains farmer/customer names, payment amounts, dates
5. CUSTOMER_LIST — Contains customer names, shop names, mobile numbers, addresses to register
6. FARMER_LIST — Contains farmer names, mobile numbers, addresses, milk type to register

${task ? `USER TASK / INSTRUCTION FOR THIS SPREADSHEET:
The user wants you to do: "${task}"
Classify the document type appropriately according to their request. For example, if they want to register customers, set the document_type to "CUSTOMER_LIST". If they want to register farmers, set the document_type to "FARMER_LIST".` : ''}

RESPOND WITH STRICT JSON FORMAT:
\`\`\`json
{
  "document_type": "COLLECTION" | "SALES" | "EXPENSE" | "PAYMENT" | "CUSTOMER_LIST" | "FARMER_LIST",
  "confidence": 1.0,
  "extracted_date": "YYYY-MM-DD or null",
  "entries": [
    {
      "name": "person/business name",
      "date": "YYYY-MM-DD",
      "fields": {
        // For COLLECTION: quantity, fat, snf, milk_type
        // For SALES: product, quantity, price, total
        // For EXPENSE: reason, amount, category
        // For PAYMENT: amount, type (received/paid)
        // For CUSTOMER_LIST: shop_name, owner_name, mobile, address
        // For FARMER_LIST: name, name_mr, mobile, address, milk_type
      }
    }
  ],
  "raw_text": "spreadsheet data",
  "notes": "any observations"
}
\`\`\`

RULES:
- Translate or transliterate Marathi/Hindi spreadsheet names/shops into English.
- Fuzzy-match the extracted names against the REGISTERED FARMERS and REGISTERED CUSTOMERS lists above. Use the exact matched name in the "name" field.
- If the spreadsheet contains names, shop names, mobile numbers, or addresses without quantities/fat/sales transaction figures, classify it as "CUSTOMER_LIST" (or "FARMER_LIST" if it lists farmers).
- If the spreadsheet contains milk collections (names with quantity, fat, SNF), classify it as "COLLECTION".
- If the spreadsheet contains sales (names with products, quantity, price, totals), classify it as "SALES".
- If the spreadsheet contains payments (names with received/paid amounts), classify it as "PAYMENT".
- Map columns dynamically to the fields (e.g. Map names to "name", shop names to "shop_name" or "name", phone numbers/mobiles to "mobile", addresses to "address", quantities to "quantity", etc.)
- If a date is missing in rows but found in headers/notes or user instructions, use that as the date
- Respond with ONLY the JSON code block. Do not write markdown text outside the code block.`;
}

// ─── INTENT PROCESSING ──────────────────────────────────────────────

/**
 * Check if a task is an analytical question or summarization request.
 */
export function isAnalyticalQuery(task = '') {
  if (!task || !task.trim()) return false;
  const lower = task.toLowerCase().trim();
  if (lower.startsWith('import') || lower.includes('import into') || lower.includes('save to database') || lower.includes('add to erp')) {
    return false;
  }
  const keywords = [
    'summar', 'calculat', 'total', 'highest', 'lowest', 'find', 'which', 'who',
    'average', 'compare', 'duplicate', 'missing', 'how many', 'how much',
    'what is', 'show me', 'report', 'explain', 'difference', 'stat', 'convert',
    'table', 'list', 'expense', 'revenue', 'profit', 'analyze', 'analysis',
    'extract', 'invoice', 'bill', 'check', 'combine', 'clean',
    'तपशील', 'एकूण', 'कोणी', 'कमी', 'जास्त', 'फरक', 'माहिती'
  ];
  return keywords.some(kw => lower.includes(kw));
}

/**
 * Process a user message through the AI engine.
 * Returns structured response with optional actions.
 */
export async function processUserMessage(text, storeSnapshot) {
  const systemPrompt = buildSystemPrompt(storeSnapshot);

  const messages = [
    { role: 'user', text }
  ];

  const aiResponse = await chatWithGemini(systemPrompt, messages);
  return parseAIResponse(aiResponse);
}

/**
 * Process a user message with conversation history and optional active uploaded file context.
 * Understands follow-up questions about uploaded files without re-uploading.
 */
export async function processConversation(conversationHistory, storeSnapshot, activeFileContext = null) {
  let systemPrompt = buildSystemPrompt(storeSnapshot);

  if (activeFileContext) {
    systemPrompt += `\n\n══════════════════════════════════════════════════════════
ACTIVE UPLOADED FILE CONTEXT:
The user previously uploaded the file "${activeFileContext.fileName}" (${activeFileContext.fileType || 'document'}).
Data summary / rows from this file:
${activeFileContext.contentSnippet || ''}

You can answer follow-up questions, run calculations, compare details, or summarize this uploaded file without asking the user to re-upload it.
══════════════════════════════════════════════════════════`;
  }

  const aiResponse = await chatWithGemini(systemPrompt, conversationHistory);
  return parseAIResponse(aiResponse);
}

/**
 * Process an uploaded image through OCR.
 * Returns extracted data for user confirmation.
 */
export async function processOCRImage(imageBase64, mimeType, storeSnapshot, task = '') {
  const ocrPrompt = buildOCRPrompt(storeSnapshot, task);

  // Step 1: Extract raw data from image
  const ocrResult = await processImageWithGemini(ocrPrompt, imageBase64, mimeType);

  // Step 2: Parse OCR JSON result
  let extracted;
  try {
    const jsonMatch = ocrResult.match(/```json\s*([\s\S]*?)```/);
    if (jsonMatch) {
      extracted = JSON.parse(jsonMatch[1]);
    } else {
      // Try parsing entire response as JSON
      extracted = JSON.parse(ocrResult);
    }
  } catch {
    // If JSON parsing fails, return the raw text for the AI to handle
    return {
      type: 'ocr_raw',
      message: 'I processed the image but couldn\'t extract structured data. Here\'s what I found:',
      rawText: ocrResult,
      action: null
    };
  }

  // Step 3: Validate and match against existing data
  const validated = validateOCRData(extracted, storeSnapshot);

  // Step 4: Build response
  return {
    type: 'ocr_result',
    message: buildOCRResponseMessage(validated),
    data: validated,
    action: {
      type: 'OCR_CONFIRM',
      data: validated
    }
  };
}

/**
 * Helper to parse Excel/ODS/CSV array buffer into JSON client-side.
 * Supports multi-sheet workbooks — returns { sheetName: [...rows] } map.
 */
export async function parseExcelData(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target.result);
        const workbook = XLSX.read(data, { type: 'array' });

        // Build a map of all sheets
        const sheetsMap = {};
        for (const sheetName of workbook.SheetNames) {
          const worksheet = workbook.Sheets[sheetName];
          const rows = XLSX.utils.sheet_to_json(worksheet, {
            defval: '',
            raw: false,
            blankrows: false
          });

          // Normalize every cell to a JSON-safe primitive. SheetJS can expose
          // special values (e.g. errors, dates, formula metadata) that should
          // never leak into later JSON serialization or preview components.
          sheetsMap[sheetName] = rows.map((row) => {
            const safeRow = {};
            for (const [key, value] of Object.entries(row || {})) {
              if (value === null || value === undefined) {
                safeRow[String(key)] = '';
              } else if (
                typeof value === 'string' ||
                typeof value === 'number' ||
                typeof value === 'boolean'
              ) {
                safeRow[String(key)] = Number.isFinite(value) || typeof value !== 'number'
                  ? value
                  : String(value);
              } else if (value instanceof Date) {
                safeRow[String(key)] = Number.isNaN(value.getTime())
                  ? ''
                  : value.toISOString();
              } else {
                safeRow[String(key)] = String(value);
              }
            }
            return safeRow;
          });
        }

        resolve(sheetsMap);
      } catch (err) {
        reject(err);
      }
    };
    reader.onerror = reject;
    reader.readAsArrayBuffer(file);
  });
}

/**
 * Export data to an Excel (.xlsx) file and trigger browser download.
 * @param {Array} rows - Array of objects (each object = one row)
 * @param {string} filename - Download filename (without extension)
 */
export function exportToExcel(rows, filename = 'gaudai_report') {
  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Report');
  XLSX.writeFile(wb, `${filename}.xlsx`);
}

/**
 * Export data to CSV and trigger browser download.
 * @param {Array} rows - Array of objects
 * @param {string} filename - Download filename (without extension)
 */
export function exportToCSV(rows, filename = 'gaudai_report') {
  const ws = XLSX.utils.json_to_sheet(rows);
  const csv = XLSX.utils.sheet_to_csv(ws);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${filename}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Build analysis prompt for analytical spreadsheet questions.
 */
export function buildExcelAnalysisPrompt(storeSnapshot, task = '') {
  const { farmers = [], customers = [] } = storeSnapshot || {};
  return `You are Gaudai AI, an intelligent dairy operations and analytics assistant.
The user uploaded a spreadsheet and asked: "${task}".

REGISTERED FARMERS:
${farmers.slice(0, 30).map(f => `${f.farmer_id}: ${f.name}`).join(', ') || 'None'}

REGISTERED CUSTOMERS:
${customers.slice(0, 30).map(c => `${c.customer_id}: ${c.shop_name}`).join(', ') || 'None'}

Spreadsheet data (JSON) is attached.
INSTRUCTIONS:
1. Answer the user's specific request accurately based on the spreadsheet data.
2. If calculating totals, sums, or averages (e.g. total milk collected, payable amounts, expenses), perform the exact arithmetic on the rows provided.
3. If searching for highest/lowest (e.g. farmer with highest supply), explicitly state the name, quantity, and details.
4. If checking for duplicates or missing values, identify the exact row numbers and problematic entries.
5. Format key data points or comparison rows as clean Markdown tables (| Header 1 | Header 2 | ...) so the user can download them as an Excel/CSV file with one click.
6. Provide actionable business insights for the dairy owner.`;
}

/**
 * Build analysis prompt for PDF document questions and summarization.
 */
export function buildPDFAnalysisPrompt(storeSnapshot, task = '') {
  const { farmers = [], customers = [] } = storeSnapshot || {};
  return `You are Gaudai AI, an intelligent dairy ERP analyst.
The user uploaded a PDF document and asked: "${task}".

REGISTERED FARMERS:
${farmers.slice(0, 30).map(f => `${f.farmer_id}: ${f.name}`).join(', ') || 'None'}

REGISTERED CUSTOMERS:
${customers.slice(0, 30).map(c => `${c.customer_id}: ${c.shop_name}`).join(', ') || 'None'}

INSTRUCTIONS:
1. Read the attached PDF thoroughly (including printed text, tables, invoices, bills, milk slips, and payment statements).
2. Answer the user's specific request accurately based on the actual text and tables in the PDF.
3. If tabular data (like collections, invoices, milk entries, expenses) is present, extract it into a clean Markdown table with headers (| Col 1 | Col 2 | ...). The user will be able to export this table directly to Excel/CSV.
4. Calculate totals, verify arithmetic consistency, and point out any discrepancies, missing fields, or duplicate entries.
5. Provide a clear summary of key dates, parties, and figures.`;
}

/**
 * Process Excel spreadsheet data using Gemini.
 * Handles multi-sheet workbooks by concatenating all sheets into the prompt.
 * Routes to:
 * - Analytical Report (with download buttons) if task is a question/analysis
 * - Spreadsheet Preview Card if no task or preview requested
 * - OCR / ERP Confirmation if task is an explicit import
 */
export async function processExcelFile(file, storeSnapshot, task = '') {
  // Step 1: Parse all sheets client-side
  const sheetsMap = await parseExcelData(file);

  // Step 2: Build combined JSON string (all sheets, max 200 rows each)
  const sheetEntries = Object.entries(sheetsMap);
  let excelJsonStr;
  if (sheetEntries.length === 1) {
    const rows = sheetEntries[0][1].slice(0, 200);
    excelJsonStr = JSON.stringify(rows, null, 2);
  } else {
    // Multi-sheet: include sheet names as context
    const combined = {};
    for (const [sheetName, rows] of sheetEntries) {
      combined[sheetName] = rows.slice(0, 100);
    }
    excelJsonStr = JSON.stringify(combined, null, 2);
  }

  // Branch A: Analytical Query / Question / Report
  if (isAnalyticalQuery(task)) {
    const analysisPrompt = buildExcelAnalysisPrompt(storeSnapshot, task);
    const geminiResult = await processExcelWithGemini(analysisPrompt, excelJsonStr);
    return {
      type: 'report',
      message: geminiResult,
      contentSnippet: excelJsonStr.slice(0, 3000),
      action: null
    };
  }

  // Branch B: If user uploaded without an explicit import instruction -> show Spreadsheet Preview Card
  const isExplicitImport = task && (task.toLowerCase().includes('import') || task.toLowerCase().includes('save to'));
  if (!isExplicitImport) {
    const totalRows = sheetEntries.reduce((sum, [, r]) => sum + (r?.length || 0), 0);
    return {
      type: 'spreadsheet_preview',
      message: `📊 Loaded **${file.name}** (${sheetEntries.length} sheet${sheetEntries.length > 1 ? 's' : ''}, ${totalRows} rows).\n\nYou can review rows, map columns to live ERP modules, or ask me any question about the data!`,
      previewData: {
        fileName: file.name,
        fileSize: file.size,
        sheetsMap
      },
      contentSnippet: excelJsonStr.slice(0, 3000),
      action: null
    };
  }

  // Branch C: Explicit Import Request -> Map to structured entries
  const excelPrompt = buildExcelPrompt(storeSnapshot, task);
  const geminiResult = await processExcelWithGemini(excelPrompt, excelJsonStr);

  let extracted;
  try {
    const jsonMatch = geminiResult.match(/```json\s*([\s\S]*?)```/);
    if (jsonMatch) {
      extracted = JSON.parse(jsonMatch[1]);
    } else {
      extracted = JSON.parse(geminiResult);
    }
  } catch {
    return {
      type: 'excel_raw',
      message: 'I processed the spreadsheet but could not map it to structured records. Here is the raw response:',
      rawText: geminiResult,
      contentSnippet: excelJsonStr.slice(0, 3000),
      action: null
    };
  }

  // Step 6: Validate entries
  const validated = validateOCRData(extracted, storeSnapshot);

  return {
    type: 'ocr_result',
    message: buildOCRResponseMessage(validated),
    data: validated,
    contentSnippet: excelJsonStr.slice(0, 3000),
    action: {
      type: 'OCR_CONFIRM',
      data: validated
    }
  };
}

/**
 * Process a PDF file through Gemini's native PDF understanding.
 * Works for both text-based PDFs and scanned PDFs (OCR).
 */
export async function processPDFFile(file, storeSnapshot, task = '') {
  // Step 1: Convert PDF to base64
  const base64 = await fileToBase64PDF(file);

  // Branch A: Analytical Query / Question / Summarization
  if (isAnalyticalQuery(task)) {
    const analysisPrompt = buildPDFAnalysisPrompt(storeSnapshot, task);
    const geminiResult = await processPDFWithGemini(analysisPrompt, base64);
    return {
      type: 'report',
      message: geminiResult,
      contentSnippet: `PDF Document (${file.name}):\n${geminiResult.slice(0, 2500)}`,
      action: null
    };
  }

  // Branch B: Document OCR extraction (invoices, collection sheets, payment receipts)
  const ocrPrompt = buildOCRPrompt(storeSnapshot, task);
  const geminiResult = await processPDFWithGemini(ocrPrompt, base64);

  // Step 4: Parse extracted JSON from response
  let extracted;
  try {
    const jsonMatch = geminiResult.match(/```json\s*([\s\S]*?)```/);
    if (jsonMatch) {
      extracted = JSON.parse(jsonMatch[1]);
    } else {
      extracted = JSON.parse(geminiResult);
    }
  } catch {
    return {
      type: 'pdf_raw',
      message: `I read the PDF **${file.name}** but couldn't extract structured records. Here's what I found:\n\n${geminiResult}`,
      contentSnippet: `PDF Document (${file.name}):\n${geminiResult.slice(0, 2500)}`,
      action: null
    };
  }

  // Step 5: Validate and match against store
  const validated = validateOCRData(extracted, storeSnapshot);

  return {
    type: 'ocr_result',
    message: buildOCRResponseMessage(validated),
    data: validated,
    contentSnippet: `PDF Document (${file.name}): ${validated.document_type} with ${validated.entries?.length || 0} entries`,
    action: {
      type: 'OCR_CONFIRM',
      data: validated
    }
  };
}

/**
 * Convert a File to base64 string (strips the data URL prefix).
 */
function fileToBase64PDF(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const base64 = reader.result.split(',')[1];
      resolve(base64);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// ─── OCR VALIDATION ─────────────────────────────────────────────────

/**
 * Validate extracted OCR data against existing business records.
 * Fuzzy-matches names to farmer_ids and customer_ids.
 */
function validateOCRData(extracted, storeSnapshot) {
  const { farmers = [], customers = [], settings = {} } = storeSnapshot;
  const baseRate = settings.baseRate || 8.5;

  // Normalize document type for robustness
  let docType = (extracted.document_type || '').toUpperCase().trim();
  if (docType.includes('CUSTOMER')) {
    docType = 'CUSTOMER_LIST';
  } else if (docType.includes('FARMER')) {
    docType = 'FARMER_LIST';
  } else if (docType.includes('COLLECT')) {
    docType = 'COLLECTION';
  } else if (docType.includes('SALE')) {
    docType = 'SALES';
  } else if (docType.includes('EXPENSE')) {
    docType = 'EXPENSE';
  } else if (docType.includes('PAYMENT')) {
    docType = 'PAYMENT';
  } else {
    docType = 'UNKNOWN';
  }

  const isValidType = docType !== 'UNKNOWN';

  const result = {
    ...extracted,
    document_type: docType,
    entries: (extracted.entries || []).map(entry => {
      const validated = { ...entry, validation: { valid: true, warnings: [] } };

      if (!isValidType) {
        validated.validation.valid = false;
        validated.validation.warnings.push("Unknown type. Specify a task in your message.");
      }

      if (docType === 'COLLECTION') {
        // Try to match farmer name
        const match = fuzzyMatchName(entry.name, farmers, 'name');
        if (match) {
          validated.matched_id = match.farmer_id;
          validated.matched_name = match.name;
        } else {
          validated.validation.valid = false;
          validated.validation.warnings.push(`Farmer "${entry.name}" not found in records`);
        }

        // Calculate rate and total if collection
        if (entry.fields) {
          const fat = parseFloat(entry.fields.fat) || 0;
          const qty = parseFloat(entry.fields.quantity) || 0;
          const rate = fat * baseRate;
          const total = rate * qty;
          validated.calculated = { rate: Math.round(rate * 100) / 100, total: Math.round(total * 100) / 100 };
        }
      }

      if (docType === 'PAYMENT') {
        // Try to match name against customers first, then farmers
        const custMatch = fuzzyMatchName(entry.name, customers, 'shop_name') || fuzzyMatchName(entry.name, customers, 'owner_name');
        const farmMatch = fuzzyMatchName(entry.name, farmers, 'name');
        if (custMatch) {
          validated.matched_id = custMatch.customer_id;
          validated.matched_name = custMatch.shop_name;
        } else if (farmMatch) {
          validated.matched_id = farmMatch.farmer_id;
          validated.matched_name = farmMatch.name;
        } else {
          validated.validation.valid = false;
          validated.validation.warnings.push(`Person "${entry.name}" not found in records`);
        }
      }

      if (docType === 'SALES') {
        // Try to match customer name
        const match = fuzzyMatchName(entry.name, customers, 'shop_name') ||
          fuzzyMatchName(entry.name, customers, 'owner_name');
        if (match) {
          validated.matched_id = match.customer_id;
          validated.matched_name = match.shop_name;
        } else {
          validated.validation.valid = false;
          validated.validation.warnings.push(`Customer "${entry.name}" not found in records`);
        }
      }

      if (docType === 'CUSTOMER_LIST' || docType === 'CUSTOMERS') {
        // Check if customer already exists (warning only, it is valid to register a new one)
        const nameToMatch = entry.fields?.shop_name || entry.fields?.owner_name || entry.name;
        const match = fuzzyMatchName(nameToMatch, customers, 'shop_name') ||
          fuzzyMatchName(nameToMatch, customers, 'owner_name');
        if (match) {
          validated.validation.warnings.push(`Customer "${nameToMatch}" matches existing: ${match.shop_name}`);
        }
      }

      if (docType === 'FARMER_LIST' || docType === 'FARMERS') {
        // Check if farmer already exists
        const nameToMatch = entry.fields?.name || entry.name;
        const match = fuzzyMatchName(nameToMatch, farmers, 'name');
        if (match) {
          validated.validation.warnings.push(`Farmer "${nameToMatch}" matches existing: ${match.name}`);
        }
      }

      // Validate date
      if (entry.date) {
        const parsed = parseFlexibleDate(entry.date);
        if (parsed) {
          validated.parsed_date = parsed;
        } else {
          validated.validation.warnings.push(`Could not parse date: "${entry.date}"`);
        }
      }

      return validated;
    })
  };

  return result;
}

function buildOCRResponseMessage(validated) {
  const { document_type, entries = [], confidence } = validated;
  const typeLabel = {
    COLLECTION: '🥛 Milk Collection',
    SALES: '🛒 Sales',
    EXPENSE: '💰 Expense',
    PAYMENT: '💳 Payment',
    CUSTOMER_LIST: '🏪 Customer List',
    CUSTOMERS: '🏪 Customer List',
    FARMER_LIST: '👨‍🌾 Farmer List',
    FARMERS: '👨‍🌾 Farmer List',
    UNKNOWN: '📄 Document'
  }[document_type] || '📄 Document';

  const validCount = entries.filter(e => e.validation?.valid).length;
  const totalCount = entries.length;
  const confPercent = Math.round((confidence || 0) * 100);

  const matchedLabel = (document_type === 'CUSTOMER_LIST' || document_type === 'CUSTOMERS' || document_type === 'FARMER_LIST' || document_type === 'FARMERS') ? 'valid' : 'matched';

  let msg = `**${typeLabel} Data Extracted** (${confPercent}% confidence)\n\n`;
  msg += `Found **${totalCount} entries** — ${validCount} ${matchedLabel}, ${totalCount - validCount} need review.\n\n`;
  msg += `Please review the data below and confirm to save.`;

  return msg;
}

// ─── RESPONSE PARSER ────────────────────────────────────────────────

/**
 * Parse AI response to extract message text and optional action blocks.
 */
function parseAIResponse(rawResponse) {
  const result = {
    type: 'message',
    message: rawResponse,
    action: null
  };

  // Check for action JSON block
  const actionMatch = rawResponse.match(/```action\s*([\s\S]*?)```/);
  if (actionMatch) {
    try {
      const action = JSON.parse(actionMatch[1]);
      result.action = action;
      // Remove action block from display message
      result.message = rawResponse.replace(/```action\s*[\s\S]*?```/, '').trim();
      result.type = 'action';
    } catch {
      // JSON parse failed — keep as plain message
    }
  }

  return result;
}

// ─── ACTION EXECUTOR ────────────────────────────────────────────────

/**
 * Execute a confirmed action through the appStore.
 * Called after user clicks "Confirm" on a DataPreviewCard.
 */
export async function executeAction(action, appStore) {
  const { type, data } = action;

  // Authorization check: only authenticated users with proper roles can write to live ERP
  const user = appStore.getState().user;
  const isAuthorized = user && ['superadmin', 'admin', 'staff', 'accountant'].includes(user.role);
  if (!isAuthorized) {
    return {
      success: false,
      message: '⚠️ Unauthorized: You must be logged in with administrative or staff privileges to import or change ERP records.'
    };
  }

  try {
    switch (type) {
      case 'ADD_COLLECTION': {
        const settings = appStore.getState().settings;
        const fat = parseFloat(data.fat) || 0;
        const qty = parseFloat(data.quantity) || 0;
        const rate = fat * (settings.baseRate || 8.5);
        const totalAmount = rate * qty;
        const paidAmount = parseFloat(data.paid_amount) || 0;
        const dueAmount = Math.max(0, totalAmount - paidAmount);

        const success = await appStore.getState().addMilkCollection({
          farmer_id: data.farmer_id,
          date: data.date || new Date().toISOString().split('T')[0],
          milk_type: data.milk_type || 'Cow',
          quantity: qty,
          fat: fat,
          snf: parseFloat(data.snf) || 8.5,
          calculated_rate: rate,
          total_amount: totalAmount,
          paid_amount: paidAmount,
          due_amount: dueAmount
        });
        return {
          success,
          message: success
            ? `✅ Milk collection saved! ${data.farmer_name || ''} — ${qty}L ${data.milk_type || ''}, Total: ₹${totalAmount.toFixed(2)}`
            : '❌ Failed to save milk collection. Please try again.'
        };
      }

      case 'ADD_EXPENSE': {
        const expenseReason = data.reason || data.description || 'Expense';
        const expenseAmount = parseFloat(data.amount || data.price || 0) || 0;
        const success = await appStore.getState().addExpense({
          date: data.date || new Date().toISOString().split('T')[0],
          reason: expenseReason,
          amount: expenseAmount,
          category: data.category || 'Other',
          payment_method: data.payment_method || 'Cash',
          notes: data.notes || data.comment || ''
        });
        return {
          success,
          message: success
            ? `✅ Expense recorded! ${expenseReason} — ₹${expenseAmount.toLocaleString('en-IN')}`
            : '❌ Failed to save expense. Please try again.'
        };
      }

      case 'ADD_SALE': {
        // Handle products -> items mapping if products are sent
        let items = data.items || [];
        if ((!items || items.length === 0) && data.products && data.products.length > 0) {
          items = data.products.map(p => ({
            product_id: p.product_id,
            product_name: p.product_name || p.name || 'Ghee 1L',
            quantity: parseFloat(p.quantity) || 1,
            unit_price: parseFloat(p.unit_price || p.price || 0) || 0,
            total: (parseFloat(p.quantity) || 1) * (parseFloat(p.unit_price || p.price || 0) || 0)
          }));
        }

        // Calculate total amount from items if not provided
        let totalAmt = parseFloat(data.total_amount || data.total || 0) || 0;
        if (totalAmt === 0 && items.length > 0) {
          totalAmt = items.reduce((sum, item) => sum + (item.total || 0), 0);
        }

        // Handle paid/due amount based on is_paid boolean or explicit numbers
        let paidAmt = 0;
        if (Object.prototype.hasOwnProperty.call(data, 'paid_amount') || Object.prototype.hasOwnProperty.call(data, 'paid')) {
          paidAmt = parseFloat(data.paid_amount || data.paid || 0) || 0;
        } else if (data.is_paid === true) {
          paidAmt = totalAmt;
        } else if (data.is_paid === false) {
          paidAmt = 0;
        }

        let dueAmt = parseFloat(data.due_amount || data.due || (totalAmt - paidAmt)) || 0;

        const success = await appStore.getState().addSale({
          customer_id: data.customer_id,
          date: data.date || data.sale_date || new Date().toISOString().split('T')[0],
          items: items,
          total_amount: totalAmt,
          paid_amount: paidAmt,
          due_amount: dueAmt
        });
        return {
          success,
          message: success
            ? `✅ Sale recorded! Bill Total: ₹${totalAmt.toLocaleString('en-IN')}`
            : '❌ Failed to save sale. Please try again.'
        };
      }

      case 'RECORD_PAYMENT': {
        const state = appStore.getState();
        const customer = state.customers.find(c => c.customer_id === data.customer_id);
        let amount = parseFloat(data.amount);
        if (isNaN(amount) || data.amount === 'all' || !data.amount) {
          amount = customer ? (customer.current_due || 0) : 0;
        }

        const success = await state.recordCustomerPayment(
          data.customer_id,
          amount
        );
        return {
          success,
          message: success
            ? `✅ Payment of ₹${amount.toLocaleString('en-IN')} recorded for ${data.customer_name || data.customer_id}`
            : '❌ Failed to record payment. Please try again.'
        };
      }

      case 'MARK_FARMER_PAID': {
        const state = appStore.getState();
        let entryId = data.entry_id;
        let amount = parseFloat(data.amount);

        // If entry_id is missing but we have farmer_id, find the oldest collection entry for this farmer with pending due
        if (!entryId && data.farmer_id) {
          const unpaid = (state.collections || [])
            .filter(c => c.farmer_id === data.farmer_id && (c.due_amount || 0) > 0)
            .sort((a, b) => a.date.localeCompare(b.date)); // Oldest first
          if (unpaid.length > 0) {
            entryId = unpaid[0].entry_id;
            if (isNaN(amount) || data.amount === 'all' || !data.amount) {
              amount = unpaid[0].due_amount || 0;
            }
          }
        }

        if (isNaN(amount)) {
          amount = 0;
        }

        if (!entryId) {
          return { success: false, message: '❌ Error: No pending due collection found for this farmer.' };
        }

        const success = await state.markFarmerPaid(entryId, amount);
        return {
          success,
          message: success
            ? `✅ Farmer payment of ₹${amount.toLocaleString('en-IN')} recorded`
            : '❌ Failed to record farmer payment. Please try again.'
        };
      }

      case 'REGISTER_FARMER': {
        const success = await appStore.getState().registerFarmer({
          name: data.name,
          name_mr: data.name_mr || '',
          mobile: data.mobile || '',
          address: data.address || '',
          milk_type: data.milk_type || 'Cow'
        });
        return {
          success,
          message: success
            ? `✅ New farmer registered: ${data.name}${data.name_mr ? ` (${data.name_mr})` : ''}`
            : '❌ Failed to register farmer. Please try again.'
        };
      }

      case 'BATCH_UPDATE_FARMER_NAMES': {
        const updatesList = Array.isArray(data.updates) ? data.updates : [];
        if (updatesList.length === 0) {
          return { success: false, message: '❌ No farmer updates provided.' };
        }
        let updatedCount = 0;
        for (const item of updatesList) {
          if (!item?.farmer_id) continue;
          const payload = {};
          if (item.name && item.name.trim()) payload.name = item.name.trim();
          if (item.name_mr && item.name_mr.trim()) payload.name_mr = item.name_mr.trim();
          if (Object.keys(payload).length === 0) continue;
          const ok = await appStore.getState().updateFarmer(item.farmer_id, payload);
          if (ok) updatedCount++;
        }
        return {
          success: updatedCount > 0,
          message: updatedCount > 0
            ? `✅ Updated bilingual names for ${updatedCount}/${updatesList.length} farmers!`
            : '❌ Failed to update farmer names.'
        };
      }

      case 'ADD_CUSTOMER': {
        const success = await appStore.getState().addCustomer({
          shop_name: data.shop_name,
          owner_name: data.owner_name,
          mobile: data.mobile || '',
          address: data.address || ''
        });
        return {
          success,
          message: success
            ? `✅ New customer added: ${data.shop_name}`
            : '❌ Failed to add customer. Please try again.'
        };
      }

      case 'OCR_CONFIRM': {
        const entries = data.entries || [];

        // Specialized Bulk Engine for Customer Imports
        if (data.document_type === 'CUSTOMER_LIST' || data.document_type === 'CUSTOMERS') {
          const rawEntries = entries
            .filter(e => e.validation?.valid !== false)
            .map((e, idx) => ({
              shop_name: e.fields?.shop_name || e.name || '',
              owner_name: e.fields?.owner_name || e.fields?.shop_name || e.name || '',
              mobile: e.fields?.mobile || '',
              address: e.fields?.address || '',
              rowNum: idx + 1
            }));

          const currentUser = appStore.getState().user;
          const importResult = await bulkImportCustomers(rawEntries, {
            user: currentUser,
            skipDuplicates: true
          });

          // Refresh store with newly imported customers
          if (importResult.success) {
            await appStore.getState().loadAllData();
          }

          const messageParts = [
            importResult.success
              ? `✅ **Customer Import Complete**`
              : `❌ **Customer Import Incomplete / Failed**`,
            `- **Import Job ID:** \`${importResult.jobId}\``,
            `- **Stage:** ${importResult.stage}`,
            `- **Total Attempted:** ${importResult.totalAttempted}`,
            `- **Successfully Created:** ${importResult.createdCount}`,
            `- **Updated:** ${importResult.updatedCount}`,
            `- **Skipped (Duplicates):** ${importResult.skippedCount}`,
            `- **Failed:** ${importResult.failedCount}`,
            `- **Execution Time:** ${(importResult.durationMs / 1000).toFixed(2)}s`
          ];

          if (importResult.error) {
            messageParts.push(`\n**Reason:** ${importResult.error}`);
            messageParts.push(`**Can Retry:** ${importResult.canRetry ? 'Yes' : 'No'}`);
          }

          if (importResult.failedCount > 0) {
            messageParts.push(`\n**Failed Entries Details:**`);
            const failedItems = (importResult.records || []).filter(r => r.status === 'failed');
            failedItems.slice(0, 5).forEach(f => {
              messageParts.push(`- Row ${f.rowNum}: ${f.shop_name || 'Unknown'} — ${f.reason}`);
            });
            if (failedItems.length > 5) {
              messageParts.push(`- ...and ${failedItems.length - 5} more`);
            }
          }

          return {
            success: importResult.success,
            message: messageParts.join('\n'),
            data: importResult
          };
        }

        // Standard processing for other document types
        const results = [];
        for (const entry of entries) {
          if (!entry.validation?.valid) continue;

          if (data.document_type === 'COLLECTION') {
            const settings = appStore.getState().settings;
            const fat = parseFloat(entry.fields?.fat) || 0;
            const qty = parseFloat(entry.fields?.quantity) || 0;
            const rate = fat * (settings.baseRate || 8.5);
            const totalAmount = rate * qty;

            const success = await appStore.getState().addMilkCollection({
              farmer_id: entry.matched_id,
              date: entry.parsed_date || data.extracted_date || new Date().toISOString().split('T')[0],
              milk_type: entry.fields?.milk_type || 'Cow',
              quantity: qty,
              fat: fat,
              snf: parseFloat(entry.fields?.snf) || 8.5,
              calculated_rate: rate,
              total_amount: totalAmount,
              paid_amount: 0,
              due_amount: totalAmount
            });
            results.push({ name: entry.matched_name || entry.name, success });
          } else if (data.document_type === 'EXPENSE') {
            const success = await appStore.getState().addExpense({
              date: entry.parsed_date || data.extracted_date || new Date().toISOString().split('T')[0],
              reason: entry.fields?.reason || entry.name,
              amount: parseFloat(entry.fields?.amount) || 0,
              category: entry.fields?.category || 'Other',
              payment_method: 'Cash',
              notes: 'Added via OCR scan'
            });
            results.push({ name: entry.name, success });
          } else if (data.document_type === 'SALES') {
            const total = parseFloat(entry.fields?.total || entry.fields?.amount || 0);
            const quantity = parseFloat(entry.fields?.quantity || 1);
            const price = parseFloat(entry.fields?.price || total);
            const product = entry.fields?.product || 'Milk';
            const items = [{
              product_id: 'prod_milk',
              product_name: product,
              quantity: quantity,
              price: price,
              total: total || (quantity * price)
            }];
            const success = await appStore.getState().addSale({
              customer_id: entry.matched_id,
              date: entry.parsed_date || data.extracted_date || new Date().toISOString().split('T')[0],
              items: items,
              total_amount: total || (quantity * price),
              paid_amount: 0,
              due_amount: total || (quantity * price)
            });
            results.push({ name: entry.matched_name || entry.name, success });
          } else if (data.document_type === 'PAYMENT') {
            const amount = parseFloat(entry.fields?.amount || 0);
            const isCustomer = entry.matched_id?.startsWith('C-') || entry.matched_id?.startsWith('cust_') || !entry.matched_id?.startsWith('F-');
            let success = false;
            if (isCustomer) {
              success = await appStore.getState().recordCustomerPayment(
                entry.matched_id,
                amount
              );
            } else {
              const state = appStore.getState();
              const unpaid = (state.collections || [])
                .filter(c => c.farmer_id === entry.matched_id && (c.due_amount || 0) > 0)
                .sort((a, b) => a.date.localeCompare(b.date));
              if (unpaid.length > 0) {
                success = await state.markFarmerPaid(unpaid[0].entry_id, amount);
              }
            }
            results.push({ name: entry.matched_name || entry.name, success });
          } else if (data.document_type === 'FARMER_LIST' || data.document_type === 'FARMERS') {
            const farmerName = entry.fields?.name || entry.name;
            const farmerNameMr = entry.fields?.name_mr || '';
            const success = await appStore.getState().registerFarmer({
              name: farmerName,
              name_mr: farmerNameMr,
              mobile: entry.fields?.mobile || '',
              address: entry.fields?.address || '',
              milk_type: entry.fields?.milk_type || 'Cow'
            });
            results.push({ name: farmerName, success });
          }
        }

        const successCount = results.filter(r => r.success).length;
        return {
          success: successCount > 0,
          message: successCount > 0 
            ? `✅ Saved ${successCount}/${results.length} entries from scanned document.`
            : `❌ Failed to save ${results.length} entries from scanned document.`
        };
      }

      default:
        return { success: false, message: `Unknown action type: ${type}` };
    }
  } catch (err) {
    console.error('executeAction error:', err);
    return { success: false, message: `❌ Error: ${err.message}` };
  }
}

// ─── REPORT GENERATOR ───────────────────────────────────────────────

/**
 * Generate a report from store data.
 */
export function generateLocalReport(reportType, storeSnapshot) {
  const { collections = [], sales = [], expenses = [], farmers = [], customers = [] } = storeSnapshot;
  const today = new Date().toLocaleDateString('en-CA');

  switch (reportType) {
    case 'daily_collection': {
      const todayEntries = collections.filter(c => c.date === today);
      const totalQty = todayEntries.reduce((s, c) => s + (c.quantity || 0), 0);
      const totalAmt = todayEntries.reduce((s, c) => s + (c.total_amount || 0), 0);
      const totalDue = todayEntries.reduce((s, c) => s + (c.due_amount || 0), 0);

      let report = `📊 **Daily Collection Report — ${today}**\n\n`;
      report += `| # | Farmer | Milk | Qty (L) | Fat | Rate | Total |\n`;
      report += `|---|--------|------|---------|-----|------|-------|\n`;
      todayEntries.forEach((e, i) => {
        const farmer = farmers.find(f => f.farmer_id === e.farmer_id);
        report += `| ${i + 1} | ${farmer?.name || e.farmer_id} | ${e.milk_type} | ${e.quantity} | ${e.fat} | ₹${(e.calculated_rate || 0).toFixed(1)} | ₹${(e.total_amount || 0).toFixed(0)} |\n`;
      });
      report += `\n**Totals:** ${totalQty}L collected | ₹${totalAmt.toFixed(0)} value | ₹${totalDue.toFixed(0)} pending`;
      return report;
    }

    case 'daily_sales': {
      const todaySales = sales.filter(s => s.date === today && !s.is_payment_record);
      const totalRevenue = todaySales.reduce((s, c) => s + (c.total_amount || 0), 0);
      const totalPaid = todaySales.reduce((s, c) => s + (c.paid_amount || 0), 0);

      let report = `📊 **Daily Sales Report — ${today}**\n\n`;
      report += `| # | Customer | Amount | Paid | Due | Status |\n`;
      report += `|---|----------|--------|------|-----|--------|\n`;
      todaySales.forEach((s, i) => {
        const customer = customers.find(c => c.customer_id === s.customer_id);
        report += `| ${i + 1} | ${customer?.shop_name || s.customer_id} | ₹${s.total_amount} | ₹${s.paid_amount} | ₹${s.due_amount} | ${s.status} |\n`;
      });
      report += `\n**Totals:** ₹${totalRevenue.toFixed(0)} revenue | ₹${totalPaid.toFixed(0)} collected`;
      return report;
    }

    case 'daily_expense': {
      const todayExp = expenses.filter(e => e.date === today);
      const totalAmt = todayExp.reduce((s, e) => s + (e.amount || 0), 0);

      let report = `📊 **Daily Expense Report — ${today}**\n\n`;
      report += `| # | Reason | Category | Amount |\n`;
      report += `|---|--------|----------|--------|\n`;
      todayExp.forEach((e, i) => {
        report += `| ${i + 1} | ${e.reason} | ${e.category} | ₹${e.amount} |\n`;
      });
      report += `\n**Total Expenses:** ₹${totalAmt.toLocaleString('en-IN')}`;
      return report;
    }

    case 'pending_dues': {
      const farmersWithDues = farmers.filter(f => (f.current_due || 0) > 0);
      const customersWithDues = customers.filter(c => (c.current_due || 0) > 0);

      let report = `📊 **Pending Dues Report**\n\n`;

      if (farmersWithDues.length > 0) {
        report += `**Farmer Dues:**\n`;
        report += `| # | Farmer | Pending |\n|---|--------|---------|\n`;
        farmersWithDues.forEach((f, i) => {
          report += `| ${i + 1} | ${f.name} | ₹${(f.current_due || 0).toLocaleString('en-IN')} |\n`;
        });
        report += `\n`;
      }

      if (customersWithDues.length > 0) {
        report += `**Customer Dues:**\n`;
        report += `| # | Customer | Pending |\n|---|----------|---------|\n`;
        customersWithDues.forEach((c, i) => {
          report += `| ${i + 1} | ${c.shop_name} | ₹${(c.current_due || 0).toLocaleString('en-IN')} |\n`;
        });
      }

      const totalFarmerDues = farmersWithDues.reduce((s, f) => s + (f.current_due || 0), 0);
      const totalCustomerDues = customersWithDues.reduce((s, c) => s + (c.current_due || 0), 0);
      report += `\n**Total Pending:** Farmers ₹${totalFarmerDues.toLocaleString('en-IN')} + Customers ₹${totalCustomerDues.toLocaleString('en-IN')} = ₹${(totalFarmerDues + totalCustomerDues).toLocaleString('en-IN')}`;
      return report;
    }

    case 'profit_loss': {
      const totalRevenue = sales.reduce((s, c) => s + (c.total_amount || 0), 0);
      const totalFarmerPayments = collections.reduce((s, c) => s + (c.paid_amount || 0), 0);
      const totalExpenses = expenses.reduce((s, e) => s + (e.amount || 0), 0);
      const netProfit = totalRevenue - totalFarmerPayments - totalExpenses;

      let report = `📊 **Profit & Loss Summary**\n\n`;
      report += `| Item | Amount |\n|------|--------|\n`;
      report += `| Total Revenue | ₹${totalRevenue.toLocaleString('en-IN')} |\n`;
      report += `| Farmer Payments | ₹${totalFarmerPayments.toLocaleString('en-IN')} |\n`;
      report += `| Operating Expenses | ₹${totalExpenses.toLocaleString('en-IN')} |\n`;
      report += `| **Net Profit** | **₹${netProfit.toLocaleString('en-IN')}** |\n`;
      return report;
    }

    default:
      return null;
  }
}

// ─── UTILITY FUNCTIONS ──────────────────────────────────────────────

/**
 * Fuzzy-match a name against a list of records.
 * Returns the best matching record or null.
 */
function fuzzyMatchName(input, records, nameField) {
  if (!input || !records.length) return null;

  const normalized = input.toLowerCase().trim();

  // Exact match first (checks primary field and Marathi name_mr when matching names)
  const exact = records.find(r =>
    (r[nameField] || '').toLowerCase().trim() === normalized ||
    (nameField === 'name' && (r.name_mr || '').toLowerCase().trim() === normalized)
  );
  if (exact) return exact;

  // Partial / contains match
  const partial = records.find(r => {
    const name = (r[nameField] || '').toLowerCase().trim();
    const nameMr = nameField === 'name' ? (r.name_mr || '').toLowerCase().trim() : '';
    return (name && (name.includes(normalized) || normalized.includes(name))) ||
      (nameMr && (nameMr.includes(normalized) || normalized.includes(nameMr)));
  });
  if (partial) return partial;

  // Word-level match (any word matches)
  const inputWords = normalized.split(/\s+/);
  let bestMatch = null;
  let bestScore = 0;

  for (const record of records) {
    const name = (record[nameField] || '').toLowerCase().trim();
    const nameWords = name.split(/\s+/);

    let matchCount = 0;
    for (const word of inputWords) {
      if (word.length >= 3 && nameWords.some(nw => nw.includes(word) || word.includes(nw))) {
        matchCount++;
      }
    }

    const score = matchCount / Math.max(inputWords.length, nameWords.length);
    if (score > bestScore && score >= 0.4) {
      bestScore = score;
      bestMatch = record;
    }
  }

  return bestMatch;
}

/**
 * Parse flexible date formats into YYYY-MM-DD.
 */
function parseFlexibleDate(dateStr) {
  if (!dateStr) return null;

  const str = dateStr.toLowerCase().trim();
  const today = new Date();

  // Relative dates
  if (str === 'today' || str === 'आज') {
    return today.toLocaleDateString('en-CA');
  }
  if (str === 'yesterday' || str === 'काल') {
    const d = new Date(today);
    d.setDate(d.getDate() - 1);
    return d.toLocaleDateString('en-CA');
  }

  // Try standard formats
  // YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;

  // DD/MM/YYYY or DD-MM-YYYY
  const dmyMatch = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (dmyMatch) {
    const day = dmyMatch[1].padStart(2, '0');
    const month = dmyMatch[2].padStart(2, '0');
    let year = dmyMatch[3];
    if (year.length === 2) year = '20' + year;
    return `${year}-${month}-${day}`;
  }

  // Try native Date parsing as fallback
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    return parsed.toLocaleDateString('en-CA');
  }

  return null;
}
