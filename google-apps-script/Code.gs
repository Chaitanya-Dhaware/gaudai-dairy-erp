/**
 * Gaudai AI Dairy ERP - Google Apps Script Backend (Code.gs)
 * Deployed as Web App: Execute as "Me", Access: "Anyone"
 * Acts as the API layer between React frontend and 4 distinct Google Spreadsheets.
 *
 * FIRST-TIME SETUP (do ONE of these):
 *   Option A – Run from editor: Call setupMaster() with your spreadsheet ID.
 *              Edit line below and run it from Apps Script > Run > setupMaster
 *   Option B – Visit the web app URL in a browser (doGet will bootstrap it).
 */

// ─── Master Spreadsheet ID is configured strictly via PropertiesService (Script Properties) ───

// Global config populated at runtime via PropertiesService
var CONFIG = {
  COLLECTION_DB_ID: "",
  CUSTOMER_DB_ID: "",
  EXPENSE_DB_ID: "",
  MASTER_DB_ID: "",
  WHATSAPP_TOKEN: "",
  WHATSAPP_PHONE_ID: "",
  BASE_RATE: "8.5",
  BUSINESS_NAME: "Gaudai AI Dairy"
};

/**
 * Constant-time string comparison to prevent timing attacks on APPS_SCRIPT_SECRET.
 */
function constantTimeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  var aLen = a.length;
  var bLen = b.length;
  var result = aLen ^ bLen;
  for (var i = 0; i < aLen; i++) {
    var bChar = i < bLen ? b.charCodeAt(i) : 0;
    result |= a.charCodeAt(i) ^ bChar;
  }
  return result === 0;
}

/**
 * Load CONFIG from script properties (persisted across calls).
 */
function loadConfigFromProperties() {
  var props = PropertiesService.getScriptProperties();
  CONFIG.MASTER_DB_ID      = props.getProperty("MASTER_DB_ID")      || "";
  CONFIG.COLLECTION_DB_ID  = props.getProperty("COLLECTION_DB_ID")  || "";
  CONFIG.CUSTOMER_DB_ID    = props.getProperty("CUSTOMER_DB_ID")    || "";
  CONFIG.EXPENSE_DB_ID     = props.getProperty("EXPENSE_DB_ID")     || "";
  CONFIG.WHATSAPP_TOKEN    = props.getProperty("WHATSAPP_TOKEN")    || "";
  CONFIG.WHATSAPP_PHONE_ID = props.getProperty("WHATSAPP_PHONE_ID") || "";
  CONFIG.BASE_RATE         = props.getProperty("BASE_RATE")         || "8.5";
  CONFIG.BUSINESS_NAME     = props.getProperty("BUSINESS_NAME")     || "Gaudai AI Dairy";
}

/**
 * Persist CONFIG back to script properties.
 */
function saveConfigToProperties() {
  var props = PropertiesService.getScriptProperties();
  if (CONFIG.MASTER_DB_ID)     props.setProperty("MASTER_DB_ID",     CONFIG.MASTER_DB_ID);
  if (CONFIG.COLLECTION_DB_ID) props.setProperty("COLLECTION_DB_ID", CONFIG.COLLECTION_DB_ID);
  if (CONFIG.CUSTOMER_DB_ID)   props.setProperty("CUSTOMER_DB_ID",   CONFIG.CUSTOMER_DB_ID);
  if (CONFIG.EXPENSE_DB_ID)    props.setProperty("EXPENSE_DB_ID",    CONFIG.EXPENSE_DB_ID);
  if (CONFIG.WHATSAPP_TOKEN)   props.setProperty("WHATSAPP_TOKEN",   CONFIG.WHATSAPP_TOKEN);
  if (CONFIG.WHATSAPP_PHONE_ID) props.setProperty("WHATSAPP_PHONE_ID", CONFIG.WHATSAPP_PHONE_ID);
  if (CONFIG.BASE_RATE)         props.setProperty("BASE_RATE",         CONFIG.BASE_RATE);
  if (CONFIG.BUSINESS_NAME)     props.setProperty("BUSINESS_NAME",     CONFIG.BUSINESS_NAME);
}

/**
 * ONE-TIME SETUP: Run this function from the Apps Script editor.
 * It saves the Master Spreadsheet ID to script properties and
 * auto-creates all sub-spreadsheets.
 */
function setupMaster(masterIdArg) {
  var props = PropertiesService.getScriptProperties();
  var masterId = masterIdArg || props.getProperty("MASTER_DB_ID");
  if (!masterId) {
    throw new Error("Please set MASTER_DB_ID in Script Properties or pass it as an argument to setupMaster(masterId).");
  }
  props.setProperty("MASTER_DB_ID", masterId);
  CONFIG.MASTER_DB_ID = masterId;
  // Trigger full auto-setup
  autoSetupSheets();
  saveConfigToProperties();
  // Set up daily midnight archive trigger
  try { setupDailyArchiveTrigger(); } catch(e) { Logger.log("Trigger setup skipped: " + e.toString()); }
  Logger.log("✅ Setup complete! Master ID: " + masterId);
  Logger.log("   Collection DB: " + CONFIG.COLLECTION_DB_ID);
  Logger.log("   Customer DB:   " + CONFIG.CUSTOMER_DB_ID);
  Logger.log("   Expense DB:    " + CONFIG.EXPENSE_DB_ID);
}

/**
 * HTTP GET Entry Point
 * Direct GET requests do not perform setups, redirections, or data mutations.
 */
function doGet(e) {
  return ContentService.createTextOutput("Gaudai AI Dairy ERP Backend Service (Active)")
    .setMimeType(ContentService.MimeType.TEXT);
}

/**
 * HTTP POST Entry Point
 * Receives JSON requests from the authorized backend proxy.
 */
var MUTATING_GAS_ACTIONS = {
  registerFarmer: true,
  updateFarmer: true,
  deleteFarmer: true,
  addMilkCollection: true,
  markFarmerPaid: true,
  addCustomer: true,
  updateCustomer: true,
  addProduct: true,
  updateProduct: true,
  deleteProduct: true,
  addSale: true,
  recordPayment: true,
  recordRefund: true,
  addExpense: true,
  deleteExpense: true
};

function getOrCreateFinancialOpsSheet(ss) {
  if (!ss) return null;
  createSheetIfMissing(ss, "Financial_Operations", [
    "op_id",
    "event_id",
    "op_type",
    "entity_id",
    "amount",
    "status",
    "details_json",
    "created_at",
    "completed_at"
  ]);
  return ss.getSheetByName("Financial_Operations");
}

function findFinancialOp(ss, opId) {
  if (!ss || !opId) return null;
  var sheet = getOrCreateFinancialOpsSheet(ss);
  var idx = findRowByColumnValue(sheet, 0, opId);
  if (idx === -1) return null;
  var row = sheet.getDataRange().getValues()[idx];
  var details = {};
  try {
    if (row[6]) details = JSON.parse(row[6]);
  } catch (e) {}
  return {
    rowNum: idx + 1,
    op_id: String(row[0] || ""),
    event_id: String(row[1] || ""),
    op_type: String(row[2] || ""),
    entity_id: String(row[3] || ""),
    amount: parseSafeFloat(row[4]),
    status: String(row[5] || ""),
    details: details
  };
}

function appendFinancialOp(ss, op) {
  var sheet = getOrCreateFinancialOpsSheet(ss);
  if (!sheet || !op || !op.op_id) return;
  if (findRowByColumnValue(sheet, 0, op.op_id) !== -1) return;
  sheet.appendRow([
    String(op.op_id),
    String(op.event_id || ""),
    String(op.op_type || ""),
    String(op.entity_id || ""),
    parseSafeFloat(op.amount),
    String(op.status || "PLANNED"),
    JSON.stringify(op.details || {}),
    new Date().toISOString(),
    op.status === "COMPLETED" ? new Date().toISOString() : ""
  ]);
}

function markFinancialOpCompleted(ss, opId) {
  if (!ss || !opId) return;
  var sheet = getOrCreateFinancialOpsSheet(ss);
  var idx = findRowByColumnValue(sheet, 0, opId);
  if (idx === -1) return;
  sheet.getRange(idx + 1, 6).setValue("COMPLETED");
  sheet.getRange(idx + 1, 9).setValue(new Date().toISOString());
}

function setFarmerDueValue(ss, farmerId, targetDue) {
  if (!ss || !farmerId) return;
  var farmSheet = ss.getSheetByName("Farmers");
  var farmRows = farmSheet ? farmSheet.getDataRange().getValues() : [];
  var roundedDue = Math.round(Math.max(0, parseSafeFloat(targetDue)) * 100) / 100;
  for (var j = 1; j < farmRows.length; j++) {
    if (String(farmRows[j][0]) === String(farmerId)) {
      farmSheet.getRange(j + 1, 6).setValue(roundedDue);
      farmSheet.getRange(j + 1, 8).setValue(roundedDue <= 0 ? "\u2705 Paid" : "\u23f3 Pending");
      return;
    }
  }
}

function getFarmerCurrentDue(ss, farmerId) {
  if (!ss || !farmerId) return 0;
  var farmSheet = ss.getSheetByName("Farmers");
  var farmRows = farmSheet ? farmSheet.getDataRange().getValues() : [];
  for (var j = 1; j < farmRows.length; j++) {
    if (String(farmRows[j][0]) === String(farmerId)) {
      return Math.max(0, parseSafeFloat(farmRows[j][5]));
    }
  }
  return 0;
}

function setCustomerDueValue(ss, customerId, targetDue) {
  if (!ss || !customerId) return;
  var custSheet = ss.getSheetByName("Customers");
  var custRows = custSheet ? custSheet.getDataRange().getValues() : [];
  var roundedDue = Math.round(Math.max(0, parseSafeFloat(targetDue)) * 100) / 100;
  for (var j = 1; j < custRows.length; j++) {
    if (String(custRows[j][0]) === String(customerId)) {
      custSheet.getRange(j + 1, 6).setValue(roundedDue);
      return;
    }
  }
}

function getCustomerCurrentDue(ss, customerId) {
  if (!ss || !customerId) return 0;
  var custSheet = ss.getSheetByName("Customers");
  var custRows = custSheet ? custSheet.getDataRange().getValues() : [];
  for (var j = 1; j < custRows.length; j++) {
    if (String(custRows[j][0]) === String(customerId)) {
      return Math.max(0, parseSafeFloat(custRows[j][5]));
    }
  }
  return 0;
}

function reconcileFarmerDue(ss, farmerId) {
  if (!ss || !farmerId) return null;
  var colSheet = ss.getSheetByName("Milk_Collections");
  var colRows = colSheet ? colSheet.getDataRange().getValues() : [];
  var sumOpenDue = 0;
  for (var i = 1; i < colRows.length; i++) {
    if (String(colRows[i][2]) === String(farmerId)) {
      sumOpenDue += Math.max(0, parseSafeFloat(colRows[i][11]));
    }
  }
  sumOpenDue = Math.round(sumOpenDue * 100) / 100;
  var currentDue = getFarmerCurrentDue(ss, farmerId);
  return {
    farmer_id: farmerId,
    current_due: currentDue,
    ledger_open_due: sumOpenDue,
    discrepancy: Math.round((currentDue - sumOpenDue) * 100) / 100,
    has_discrepancy: Math.abs(currentDue - sumOpenDue) > 0.001
  };
}

function reconcileCustomerDue(ss, customerId) {
  if (!ss || !customerId) return null;
  var salesSheet = ss.getSheetByName("Sales");
  var salesRows = salesSheet ? salesSheet.getDataRange().getValues() : [];
  var sumOpenDue = 0;
  for (var i = 1; i < salesRows.length; i++) {
    if (String(salesRows[i][1]) === String(customerId)) {
      sumOpenDue += Math.max(0, parseSafeFloat(salesRows[i][6]));
    }
  }
  sumOpenDue = Math.round(sumOpenDue * 100) / 100;
  var currentDue = getCustomerCurrentDue(ss, customerId);
  return {
    customer_id: customerId,
    current_due: currentDue,
    ledger_open_due: sumOpenDue,
    discrepancy: Math.round((currentDue - sumOpenDue) * 100) / 100,
    has_discrepancy: Math.abs(currentDue - sumOpenDue) > 0.001
  };
}

function reconcileAllBalances() {
  var discrepancies = [];
  var farmersChecked = 0;
  var customersChecked = 0;
  var opsRecovered = 0;

  if (CONFIG.COLLECTION_DB_ID) {
    var colSS = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
    var colOpsSheet = getOrCreateFinancialOpsSheet(colSS);
    var colOpsRows = colOpsSheet ? colOpsSheet.getDataRange().getValues() : [];
    for (var opI = 1; opI < colOpsRows.length; opI++) {
      if (String(colOpsRows[opI][5]) === "PLANNED") {
        var fOpDetails = {};
        try { if (colOpsRows[opI][6]) fOpDetails = JSON.parse(colOpsRows[opI][6]); } catch (e) {}
        if (fOpDetails && fOpDetails.target_farmer_due !== undefined && colOpsRows[opI][3]) {
          setFarmerDueValue(colSS, String(colOpsRows[opI][3]), fOpDetails.target_farmer_due);
          markFinancialOpCompleted(colSS, String(colOpsRows[opI][0]));
          opsRecovered++;
        }
      }
    }

    var farmSheet = colSS.getSheetByName("Farmers");
    var farmRows = farmSheet ? farmSheet.getDataRange().getValues() : [];
    for (var i = 1; i < farmRows.length; i++) {
      var fid = String(farmRows[i][0] || "");
      if (!fid) continue;
      farmersChecked++;
      var fRes = reconcileFarmerDue(colSS, fid);
      if (fRes && fRes.has_discrepancy) {
        discrepancies.push({
          type: "farmer",
          id: fid,
          current_due: fRes.current_due,
          ledger_open_due: fRes.ledger_open_due,
          discrepancy: fRes.discrepancy,
          needs_manual_review: true
        });
      }
    }
  }

  if (CONFIG.CUSTOMER_DB_ID) {
    var custSS = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
    var custOpsSheet = getOrCreateFinancialOpsSheet(custSS);
    var custOpsRows = custOpsSheet ? custOpsSheet.getDataRange().getValues() : [];
    for (var opJ = 1; opJ < custOpsRows.length; opJ++) {
      if (String(custOpsRows[opJ][5]) === "PLANNED") {
        var cOpDetails = {};
        try { if (custOpsRows[opJ][6]) cOpDetails = JSON.parse(custOpsRows[opJ][6]); } catch (e) {}
        if (cOpDetails && cOpDetails.target_customer_due !== undefined && custOpsRows[opJ][3]) {
          setCustomerDueValue(custSS, String(custOpsRows[opJ][3]), cOpDetails.target_customer_due);
          markFinancialOpCompleted(custSS, String(custOpsRows[opJ][0]));
          opsRecovered++;
        }
      }
    }

    var custSheet = custSS.getSheetByName("Customers");
    var custRows = custSheet ? custSheet.getDataRange().getValues() : [];
    for (var j = 1; j < custRows.length; j++) {
      var cid = String(custRows[j][0] || "");
      if (!cid) continue;
      customersChecked++;
      var cRes = reconcileCustomerDue(custSS, cid);
      if (cRes && cRes.has_discrepancy) {
        discrepancies.push({
          type: "customer",
          id: cid,
          current_due: cRes.current_due,
          ledger_open_due: cRes.ledger_open_due,
          discrepancy: cRes.discrepancy,
          needs_manual_review: true
        });
      }
    }
  }

  return {
    success: true,
    data: {
      farmers_checked: farmersChecked,
      customers_checked: customersChecked,
      ops_recovered: opsRecovered,
      discrepancies: discrepancies
    }
  };
}

function findRowByColumnValue(sheet, colIndex, targetValue) {
  if (!sheet || targetValue === undefined || targetValue === null || targetValue === "") return -1;
  var rows = sheet.getDataRange().getValues();
  var targetStr = String(targetValue);
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][colIndex]) === targetStr) {
      return i;
    }
  }
  return -1;
}

function canonicalizeGasValue(val) {
  if (val === null || val === undefined) return null;
  if (Array.isArray(val)) {
    return val.map(canonicalizeGasValue);
  }
  if (typeof val === 'object') {
    var sorted = {};
    var keys = Object.keys(val).sort();
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (val[k] !== undefined) {
        sorted[k] = canonicalizeGasValue(val[k]);
      }
    }
    return sorted;
  }
  return val;
}

function computeGasRequestHash(action, requestData) {
  var filtered = {};
  for (var k in requestData) {
    if (!Object.prototype.hasOwnProperty.call(requestData, k)) continue;
    if (k === 'secret' || k === 'event_id' || k === 'idempotencyKey') continue;
    filtered[k] = requestData[k];
  }
  var canonical = JSON.stringify({ action: action, body: canonicalizeGasValue(filtered) });
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, canonical);
  var hex = [];
  for (var i = 0; i < bytes.length; i++) {
    var b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hex.push(('0' + b.toString(16)).slice(-2));
  }
  return hex.join('');
}

function getOrCreateProcessedEventsSheet() {
  if (!CONFIG.MASTER_DB_ID) return null;
  var ssMaster = SpreadsheetApp.openById(CONFIG.MASTER_DB_ID);
  createSheetIfMissing(ssMaster, "Processed_Events", [
    "event_id",
    "gas_action",
    "aggregate_id",
    "processed_at",
    "response_json",
    "request_hash"
  ]);
  return ssMaster.getSheetByName("Processed_Events");
}

function findProcessedEvent(eventId) {
  if (!eventId) return null;
  var cacheKey = "evt_" + String(eventId);
  try {
    var cache = CacheService.getScriptCache();
    var cached = cache.get(cacheKey);
    if (cached !== null) {
      var parsedCache = JSON.parse(cached);
      if (parsedCache && typeof parsedCache === 'object' && Object.prototype.hasOwnProperty.call(parsedCache, 'request_hash')) {
        return { found: true, data: parsedCache.data, gas_action: parsedCache.gas_action || "", request_hash: parsedCache.request_hash || "" };
      }
      return { found: true, data: parsedCache, gas_action: "", request_hash: "" };
    }
  } catch (cacheErr) {}

  var sheet = getOrCreateProcessedEventsSheet();
  if (!sheet) {
    throw new Error("Processed_Events sheet is unavailable.");
  }

  var rows = sheet.getDataRange().getValues();
  for (var i = rows.length - 1; i >= 1; i--) {
    if (String(rows[i][0]) === String(eventId)) {
      var parsedData = null;
      try {
        if (rows[i][4]) parsedData = JSON.parse(rows[i][4]);
      } catch (parseErr) {}
      var gasAction = String(rows[i][1] || "");
      var reqHash = String(rows[i][5] || "");
      try {
        CacheService.getScriptCache().put(cacheKey, JSON.stringify({
          data: parsedData,
          gas_action: gasAction,
          request_hash: reqHash
        }), 21600);
      } catch (cachePutErr) {}
      return { found: true, data: parsedData, gas_action: gasAction, request_hash: reqHash };
    }
  }
  return null;
}

function recordProcessedEvent(eventId, gasAction, aggregateId, responseData, requestHash) {
  if (!eventId) return;
  var serialized = JSON.stringify(responseData !== undefined ? responseData : null);
  var sheet = getOrCreateProcessedEventsSheet();
  if (!sheet) {
    throw new Error("Processed_Events sheet is unavailable.");
  }
  sheet.appendRow([
    String(eventId),
    String(gasAction || ""),
    String(aggregateId || ""),
    new Date().toISOString(),
    serialized,
    String(requestHash || "")
  ]);
  try {
    CacheService.getScriptCache().put("evt_" + String(eventId), JSON.stringify({
      data: responseData !== undefined ? responseData : null,
      gas_action: String(gasAction || ""),
      request_hash: String(requestHash || "")
    }), 21600);
  } catch (cacheErr) {}
}

function extractAggregateId(requestData, result) {
  var d = (result && result.data) ? result.data : {};
  return (
    requestData.aggregate_id ||
    d.entry_id ||
    d.bill_id ||
    d.refund_id ||
    d.payment_id ||
    d.farmer_id ||
    d.customer_id ||
    d.product_id ||
    d.expense_id ||
    requestData.entryId ||
    requestData.entry_id ||
    requestData.bill_id ||
    requestData.refund_id ||
    requestData.payment_id ||
    requestData.farmer_id ||
    requestData.customer_id ||
    requestData.product_id ||
    requestData.expense_id ||
    ""
  );
}

function getOperationCheckpoints(eventId) {
  if (!eventId) return {};
  try {
    var raw = PropertiesService.getScriptProperties().getProperty("chk_" + String(eventId));
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    return {};
  }
}

function hasStepCompleted(eventId, stepName) {
  if (!eventId) return false;
  var chk = getOperationCheckpoints(eventId);
  return chk[stepName] === true;
}

function getCheckpointValue(eventId, key) {
  if (!eventId) return undefined;
  var chk = getOperationCheckpoints(eventId);
  return chk[key];
}

function markStepCompleted(eventId, stepName, extraMap) {
  if (!eventId) return;
  try {
    var props = PropertiesService.getScriptProperties();
    var chk = getOperationCheckpoints(eventId);
    chk[stepName] = true;
    if (extraMap && typeof extraMap === 'object') {
      for (var k in extraMap) {
        if (Object.prototype.hasOwnProperty.call(extraMap, k)) {
          chk[k] = extraMap[k];
        }
      }
    }
    props.setProperty("chk_" + String(eventId), JSON.stringify(chk));
  } catch (e) {}
}

function clearOperationCheckpoints(eventId) {
  if (!eventId) return;
  try {
    var props = PropertiesService.getScriptProperties();
    if (typeof props.deleteProperty === 'function') {
      props.deleteProperty("chk_" + String(eventId));
    } else {
      props.setProperty("chk_" + String(eventId), "");
    }
  } catch (e) {}
}

function executeWithIdempotency(action, requestData, runner) {
  var eventId = requestData.event_id || requestData.idempotencyKey || null;
  if (!eventId || !MUTATING_GAS_ACTIONS[action]) {
    return runner(null);
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return {
      success: false,
      deduplicated: false,
      retryable: true,
      event_id: eventId,
      error: "Concurrent lock timeout. Please retry."
    };
  }

  try {
    var requestHash = computeGasRequestHash(action, requestData);
    var existing;
    try {
      existing = findProcessedEvent(eventId);
    } catch (lookupErr) {
      logErrorToSheets("Processed_Events lookup failed for " + eventId + ": " + lookupErr.toString());
      return {
        success: false,
        deduplicated: false,
        retryable: true,
        event_id: eventId,
        error: "Idempotency lookup failed. Please retry."
      };
    }

    if (existing && existing.found) {
      var actionMismatch = existing.gas_action && existing.gas_action !== action;
      var hashMismatch = existing.request_hash && existing.request_hash !== requestHash;
      if (actionMismatch || hashMismatch) {
        return {
          success: false,
          deduplicated: false,
          retryable: false,
          event_id: eventId,
          error: "Idempotency conflict: event_id reused with different action or payload."
        };
      }
      return {
        success: true,
        deduplicated: true,
        event_id: eventId,
        action: action,
        data: existing.data,
        message: "Event already processed."
      };
    }

    var result;
    try {
      result = runner(eventId);
    } catch (execErr) {
      logErrorToSheets("Action " + action + " failed for " + eventId + ": " + execErr.toString());
      return {
        success: false,
        deduplicated: false,
        retryable: true,
        event_id: eventId,
        error: execErr.message || execErr.toString()
      };
    }

    if (!result || result.success !== true) {
      return {
        success: false,
        deduplicated: false,
        retryable: result && result.retryable !== undefined ? result.retryable : true,
        event_id: eventId,
        error: (result && result.error) || "Operation failed."
      };
    }

    var aggregateId = extractAggregateId(requestData, result);
    try {
      recordProcessedEvent(eventId, action, aggregateId, result.data || null, requestHash);
      clearOperationCheckpoints(eventId);
    } catch (recordErr) {
      logErrorToSheets("Processed_Events write failed for " + eventId + ": " + recordErr.toString());
      return {
        success: false,
        deduplicated: false,
        retryable: true,
        event_id: eventId,
        error: "Business write completed, but failed to record Processed_Events. Safe to retry."
      };
    }

    var finalResult = {};
    for (var k in result) {
      if (Object.prototype.hasOwnProperty.call(result, k)) {
        finalResult[k] = result[k];
      }
    }
    finalResult.success = true;
    finalResult.deduplicated = false;
    finalResult.event_id = eventId;
    return finalResult;
  } finally {
    try {
      lock.releaseLock();
    } catch (unlockErr) {}
  }
}

function doPost(e) {
  var response = {};
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return ContentService.createTextOutput(JSON.stringify({
        success: false,
        error: "Unauthorized."
      })).setMimeType(ContentService.MimeType.JSON);
    }

    var requestData;
    try {
      requestData = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return ContentService.createTextOutput(JSON.stringify({
        success: false,
        error: "Unauthorized."
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // Fail-closed secret verification:
    // If stored APPS_SCRIPT_SECRET is missing, empty, or shorter than 32 characters, reject every POST immediately.
    // Also reject if the provided secret is missing, empty, shorter than 32 characters, or does not match.
    // This check strictly runs before loadConfigFromProperties, openById, or any other work.
    var props = PropertiesService.getScriptProperties();
    var storedSecret = props ? props.getProperty("APPS_SCRIPT_SECRET") : null;
    var providedSecret = (requestData && requestData.secret) ? String(requestData.secret) : null;

    if (!storedSecret || typeof storedSecret !== 'string' || storedSecret.length < 32 ||
        !providedSecret || typeof providedSecret !== 'string' || providedSecret.length < 32 ||
        !constantTimeCompare(providedSecret, storedSecret)) {
      return ContentService.createTextOutput(JSON.stringify({
        success: false,
        error: "Unauthorized."
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // Defense-in-depth: Reject client-supplied spreadsheet IDs
    if (requestData.sheetsIdMaster || requestData.sheetsIdCollection || requestData.sheetsIdCustomer || requestData.sheetsIdExpense) {
      return ContentService.createTextOutput(JSON.stringify({
        success: false,
        error: "Client-supplied spreadsheet IDs are forbidden."
      })).setMimeType(ContentService.MimeType.JSON);
    }

    var action = requestData.action;

    // Load IDs from PropertiesService (persisted, secure)
    loadConfigFromProperties();

    var isSetupCompleted = props.getProperty("SETUP_COMPLETED") === "true";
    if (!isSetupCompleted || !CONFIG.MASTER_DB_ID || !CONFIG.COLLECTION_DB_ID || !CONFIG.CUSTOMER_DB_ID || !CONFIG.EXPENSE_DB_ID) {
      loadSettingsFromSheets();
      autoSetupSheets();
      saveConfigToProperties();
      if (CONFIG.MASTER_DB_ID && CONFIG.COLLECTION_DB_ID && CONFIG.CUSTOMER_DB_ID && CONFIG.EXPENSE_DB_ID) {
        props.setProperty("SETUP_COMPLETED", "true");
      }
    }

    var result = executeWithIdempotency(action, requestData, function(activeEventId) {
      switch (action) {
      // --- BATCH LOADING ---
      case 'batchLoadData':
        return batchLoadData();
      case 'importBackupData':
        return importBackupData(requestData);
      case 'getSpreadsheetTabUrl':
        return getSpreadsheetTabUrl(requestData);
      case 'clearTransactions':
        return clearTransactions(requestData);

      // --- DAILY ARCHIVE ACTIONS ---
      case 'archivePreviousDayData':
        return archivePreviousDayData();
      case 'archiveSpecificDate':
        return archiveSpecificDate(requestData);
      case 'setupDailyArchiveTrigger':
        return setupDailyArchiveTrigger();
      case 'getArchiveStatus':
        return getArchiveStatus();

      // --- DAILY SPREADSHEET MANAGEMENT ---
      case 'getDailySpreadsheetAdmin':
        return getDailySpreadsheetAdmin(requestData);
      case 'getDailySpreadsheetInfo':
        return getDailySpreadsheetInfo(requestData);
      case 'resyncDailySpreadsheet':
        return resyncDailySpreadsheet(requestData);
      case 'verifyDailySpreadsheet':
        return verifyDailySpreadsheet(requestData);
      case 'migrateToDailySpreadsheets':
        return migrateToDailySpreadsheets(requestData);
      case 'prepareDailySpreadsheet':
        return prepareDailySpreadsheet();

      // --- COLLECTION DB ACTIONS ---
      case 'registerFarmer':
        return registerFarmer(requestData);
      case 'updateFarmer':
        return updateFarmer(requestData);
      case 'deleteFarmer':
        return deleteFarmer(requestData);
      case 'getFarmerList':
        return getFarmerList();
      case 'addMilkCollection':
        return addMilkCollection(requestData, activeEventId);
      case 'getCollectionEntries':
        return getCollectionEntries();
      case 'markFarmerPaid':
        return markFarmerPaid(
          requestData.entryId || requestData.entry_id,
          requestData.amount,
          requestData.payment_id || requestData.event_id || requestData.idempotencyKey,
          activeEventId
        );

      // --- CUSTOMER DB ACTIONS ---
      case 'addCustomer':
        return addCustomer(requestData);
      case 'updateCustomer':
        return updateCustomer(requestData);
      case 'getCustomerList':
        return getCustomerList();
      case 'getProductList':
        return getProductList();
      case 'addProduct':
        return addProduct(requestData);
      case 'updateProduct':
        return updateProduct(requestData.product_id, requestData.data || requestData, requestData.new_product_id);
      case 'deleteProduct':
        return deleteProduct(requestData.product_id);
      case 'addSale':
        return addSale(requestData, activeEventId);
      case 'recordPayment':
        return recordPayment(
          requestData.customer_id,
          requestData.amount,
          requestData.payment_id || requestData.event_id || requestData.idempotencyKey,
          activeEventId
        );
      case 'recordRefund':
        return recordRefund(requestData, activeEventId);
      case 'reconcileBalances':
        return reconcileAllBalances();
      case 'getSalesHistory':
        return getSalesHistory();

      // --- EXPENSE DB ACTIONS ---
      case 'addExpense':
        return addExpense(requestData);
      case 'getExpenses':
        return getExpenses();
      case 'deleteExpense':
        return deleteExpense(requestData.expense_id);

      // --- MASTER ACCOUNTS ACTIONS ---
      case 'getMasterFinancialSummary':
        return getMasterFinancialSummary();
      case 'getCashFlowStatement':
        return getCashFlowStatement();

      // --- SETTINGS CONFIGS ---
      case 'getSettings':
        return { success: true, data: getSettingsTable() };
      case 'updateSettings':
        return updateSettingsTable(requestData);

      default:
        return { success: false, retryable: false, error: "Action not recognized." };
      }
    });

    response = result;
  } catch (error) {
    response.success = false;
    response.error = "An error occurred while processing the request.";
    logErrorToSheets(error.toString());
  }

  return ContentService.createTextOutput(JSON.stringify(response))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Auto-create Spreadsheet Databases and sheets with correct headers if missing
 */
function autoSetupSheets() {
  // Priority: already set > PropertiesService > active spreadsheet
  if (!CONFIG.MASTER_DB_ID) {
    var props = PropertiesService.getScriptProperties();
    CONFIG.MASTER_DB_ID = props.getProperty("MASTER_DB_ID") || "";
  }
  if (!CONFIG.MASTER_DB_ID) {
    try {
      CONFIG.MASTER_DB_ID = SpreadsheetApp.getActiveSpreadsheet().getId();
    } catch(e) {
      // Standalone script — need explicit ID
    }
  }
  // Save whatever we found so future calls skip this step
  if (CONFIG.MASTER_DB_ID) {
    PropertiesService.getScriptProperties().setProperty("MASTER_DB_ID", CONFIG.MASTER_DB_ID);
  }

  if (CONFIG.MASTER_DB_ID) {
    try {
      var ssMaster = SpreadsheetApp.openById(CONFIG.MASTER_DB_ID);
      createSheetIfMissing(ssMaster, "Settings", ["key", "value"]);
      createSheetIfMissing(ssMaster, "Error_Logs", ["timestamp", "message"]);
      createSheetIfMissing(ssMaster, "Processed_Events", ["event_id", "gas_action", "aggregate_id", "processed_at", "response_json", "request_hash"]);
      
      // Seed default settings row if Settings is empty
      var settingsSheet = ssMaster.getSheetByName("Settings");
      if (settingsSheet.getLastRow() <= 1) {
        settingsSheet.appendRow(["baseRate", "8.5"]);
        settingsSheet.appendRow(["businessName", "Gaudai AI Dairy"]);
      }
    } catch(e) {}
  }

  // Helper to get settings values
  function getSettingValue(key) {
    try {
      var ss = SpreadsheetApp.openById(CONFIG.MASTER_DB_ID);
      var sheet = ss.getSheetByName("Settings");
      var data = sheet.getDataRange().getValues();
      for (var i = 1; i < data.length; i++) {
        if (data[i][0] === key) return data[i][1];
      }
    } catch(e) {}
    return "";
  }

  function saveSettingValue(key, val) {
    try {
      var ss = SpreadsheetApp.openById(CONFIG.MASTER_DB_ID);
      var sheet = ss.getSheetByName("Settings");
      var data = sheet.getDataRange().getValues();
      for (var i = 1; i < data.length; i++) {
        if (data[i][0] === key) {
          sheet.getRange(i + 1, 2).setValue(val);
          return;
        }
      }
      sheet.appendRow([key, val]);
    } catch(e) {}
  }

  // Load dynamically if unset
  CONFIG.COLLECTION_DB_ID = CONFIG.COLLECTION_DB_ID || getSettingValue("sheetsIdCollection");
  CONFIG.CUSTOMER_DB_ID = CONFIG.CUSTOMER_DB_ID || getSettingValue("sheetsIdCustomer");
  CONFIG.EXPENSE_DB_ID = CONFIG.EXPENSE_DB_ID || getSettingValue("sheetsIdExpense");

  // 1. COLLECTION_DB Auto-Create
  if (!CONFIG.COLLECTION_DB_ID && CONFIG.MASTER_DB_ID) {
    try {
      var newSS = SpreadsheetApp.create("Gaudai_Collection_DB");
      CONFIG.COLLECTION_DB_ID = newSS.getId();
      saveSettingValue("sheetsIdCollection", CONFIG.COLLECTION_DB_ID);
    } catch(e) {}
  }
  
  if (CONFIG.COLLECTION_DB_ID) {
    try {
      var ss = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
      createSheetIfMissing(ss, "Farmers", ["farmer_id", "name", "mobile", "address", "milk_type", "current_due", "created_at"]);
      createSheetIfMissing(ss, "Milk_Collections", ["entry_id", "farmer_name", "farmer_id", "date", "milk_type", "quantity", "fat", "snf", "calculated_rate", "total_amount", "paid_amount", "due_amount", "status", "timestamp"]);
      createSheetIfMissing(ss, "Payments", ["payment_id", "farmer_id", "farmer_name", "amount", "date", "notes", "timestamp"]);
      createSheetIfMissing(ss, "Financial_Operations", ["op_id", "event_id", "op_type", "entity_id", "amount", "status", "details_json", "created_at", "completed_at"]);
      
      var defaultSheet = ss.getSheetByName("Sheet1");
      if (defaultSheet && ss.getSheets().length > 1) {
        ss.deleteSheet(defaultSheet);
      }
    } catch(e) {}
  }

  // 2. CUSTOMER_DB Auto-Create
  if (!CONFIG.CUSTOMER_DB_ID && CONFIG.MASTER_DB_ID) {
    try {
      var newSS = SpreadsheetApp.create("Gaudai_Customer_DB");
      CONFIG.CUSTOMER_DB_ID = newSS.getId();
      saveSettingValue("sheetsIdCustomer", CONFIG.CUSTOMER_DB_ID);
    } catch(e) {}
  }

  if (CONFIG.CUSTOMER_DB_ID) {
    try {
      var ss = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
      createSheetIfMissing(ss, "Customers", ["customer_id", "shop_name", "owner_name", "mobile", "address", "current_due", "created_at"]);
      createSheetIfMissing(ss, "Products", ["product_id", "product_name", "category", "unit_price", "status", "updated_at"]);
      
      // Seed default products on creation if empty
      var prodSheet = ss.getSheetByName("Products");
      if (prodSheet.getLastRow() <= 1) {
        var defaultProds = [
          ["P001", "Milk Packet 500ml", "Milk", 30, "Active", new Date().toISOString()],
          ["P002", "Milk Packet 1L", "Milk", 62, "Active", new Date().toISOString()],
          ["P003", "Curd Cup 200g", "Curd", 25, "Active", new Date().toISOString()],
          ["P004", "Curd Packet 500g", "Curd", 55, "Active", new Date().toISOString()],
          ["P005", "Lassi Cup 200ml", "Lassi", 20, "Active", new Date().toISOString()],
          ["P006", "Lassi Box 500ml", "Lassi", 45, "Active", new Date().toISOString()],
          ["P007", "Shrikhand Cup 100g", "Shrikhand", 35, "Active", new Date().toISOString()]
        ];
        defaultProds.forEach(function(row) { prodSheet.appendRow(row); });
      }

      createSheetIfMissing(ss, "Sales", ["bill_id", "customer_id", "customer_name", "date", "total_amount", "paid_amount", "due_amount", "status", "timestamp"]);
      createSheetIfMissing(ss, "Payments", ["payment_id", "customer_id", "customer_name", "amount", "date", "timestamp"]);
      createSheetIfMissing(ss, "Refunds", ["refund_id", "payment_id", "customer_id", "amount", "refund_method", "external_reference", "status", "confirmed_at", "notes"]);
      createSheetIfMissing(ss, "Financial_Operations", ["op_id", "event_id", "op_type", "entity_id", "amount", "status", "details_json", "created_at", "completed_at"]);
      
      var defaultSheet = ss.getSheetByName("Sheet1");
      if (defaultSheet && ss.getSheets().length > 1) {
        ss.deleteSheet(defaultSheet);
      }
    } catch(e) {}
  }

  // 3. EXPENSE_DB Auto-Create
  if (!CONFIG.EXPENSE_DB_ID && CONFIG.MASTER_DB_ID) {
    try {
      var newSS = SpreadsheetApp.create("Gaudai_Expense_DB");
      CONFIG.EXPENSE_DB_ID = newSS.getId();
      saveSettingValue("sheetsIdExpense", CONFIG.EXPENSE_DB_ID);
    } catch(e) {}
  }

  if (CONFIG.EXPENSE_DB_ID) {
    try {
      var ss = SpreadsheetApp.openById(CONFIG.EXPENSE_DB_ID);
      createSheetIfMissing(ss, "Expenses", ["expense_id", "date", "reason", "amount", "category", "payment_method", "notes", "timestamp"]);
    } catch(e) {}
  }
}

function createSheetIfMissing(ss, sheetName, headers) {
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
    sheet.appendRow(headers);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight("bold");
  }
}

/** Look up farmer name from Farmers sheet by farmer_id */
function getFarmerNameById(ss, farmerId) {
  try {
    var sheet = ss.getSheetByName("Farmers");
    if (!sheet) return farmerId;
    var data = sheet.getDataRange().getValues();
    for (var i = 1; i < data.length; i++) {
      if (data[i][0] === farmerId) return data[i][1] || farmerId;
    }
  } catch(e) {}
  return farmerId;
}

/** Look up customer shop name from Customers sheet by customer_id */
function getCustomerNameById(ss, customerId) {
  try {
    var sheet = ss.getSheetByName("Customers");
    if (!sheet) return customerId;
    var data = sheet.getDataRange().getValues();
    for (var i = 1; i < data.length; i++) {
      if (data[i][0] === customerId) return data[i][1] || customerId;
    }
  } catch(e) {}
  return customerId;
}

/** Helper to check if a cell value is actually a shifted value (like a date or number) rather than a name */
function isShiftedValue(val) {
  if (val === undefined || val === null) return false;
  if (val instanceof Date) return true;
  if (typeof val === 'number') return true;
  var str = String(val).trim();
  if (str === "") return false;
  if (!isNaN(Number(str))) return true;
  var parsedDate = Date.parse(str);
  if (!isNaN(parsedDate)) {
    if (/[\d\/\-:]/.test(str) || /(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(str)) {
      return true;
    }
  }
  return false;
}

/**
 * Migrates existing Milk_Collections and Daily_ sheets to new format:
 * - Replaces entry_id (col A) with farmer_name
 * - Converts full ISO timestamp (col M) to time-only (hh:mm a IST)
 * Safe to call multiple times (skips if already migrated).
 */
function reformatMilkCollections(ss) {
  try {
    if (!ss) {
      loadConfigFromProperties();
      ss = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
    }
    Logger.log("reformatMilkCollections: Starting schema check...");
    var tz = "Asia/Kolkata";
    var sheets = ss.getSheets();
    var farmersSheet = ss.getSheetByName("Farmers");
    var farmerMap = {};
    if (farmersSheet) {
      var fd = farmersSheet.getDataRange().getValues();
      for (var f = 1; f < fd.length; f++) {
        var fid = String(fd[f][0] || "").trim().toUpperCase();
        if (fid) {
          farmerMap[fid] = fd[f][1] || fd[f][0];
        }
      }
      Logger.log("reformatMilkCollections: Loaded " + Object.keys(farmerMap).length + " farmers from Farmers sheet.");
    } else {
      Logger.log("reformatMilkCollections: WARNING: Farmers sheet not found.");
    }
    
    var targetSheets = [];
    for (var s = 0; s < sheets.length; s++) {
      var n = sheets[s].getName();
      if (n === "Milk_Collections" || n.indexOf("Daily_") === 0) {
        targetSheets.push(sheets[s]);
      }
    }
    
    for (var t = 0; t < targetSheets.length; t++) {
      var sh = targetSheets[t];
      Logger.log("reformatMilkCollections: Checking sheet '" + sh.getName() + "'...");
      var lastRow = sh.getLastRow();
      if (lastRow < 1) {
        Logger.log("reformatMilkCollections: Sheet '" + sh.getName() + "' is empty. Skipping.");
        continue;
      }
      
      // Get current header
      var headerRange = sh.getRange(1, 1, 1, sh.getLastColumn());
      var header = headerRange.getValues()[0];
      Logger.log("reformatMilkCollections: Current headers = " + JSON.stringify(header));
      
      // Check if "farmer_name" column is missing
      var farmerNameColIndex = header.indexOf("farmer_name");
      
      if (farmerNameColIndex === -1) {
        Logger.log("reformatMilkCollections: Column 'farmer_name' is missing. Inserting at column B...");
        // Insert new column at index 2 (Column B) for farmer_name
        sh.insertColumnAfter(1);
        sh.getRange(1, 2).setValue("farmer_name").setFontWeight("bold");
        
        // Refresh last row and header
        lastRow = sh.getLastRow();
        header = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
        
        // Fill existing rows with farmer name looked up by farmer_id (which has shifted to column 3 / index 2)
        if (lastRow > 1) {
          var dataRange = sh.getRange(2, 1, lastRow - 1, sh.getLastColumn());
          var rows = dataRange.getValues();
          for (var r = 0; r < rows.length; r++) {
            var fid = String(rows[r][2] || "").trim().toUpperCase(); // Column C is index 2
            rows[r][1] = farmerMap[fid] || rows[r][2] || fid; // Write to Column B (index 1)
          }
          dataRange.setValues(rows);
        }
        Logger.log("reformatMilkCollections: Column B inserted and backfilled.");
      }
      
      // Make sure first column is "entry_id" and second is "farmer_name"
      sh.getRange(1, 1).setValue("entry_id").setFontWeight("bold");
      sh.getRange(1, 2).setValue("farmer_name").setFontWeight("bold");
      
      // Update col N header if exists (time header)
      if (sh.getLastColumn() >= 14) {
        sh.getRange(1, 14).setValue("time").setFontWeight("bold");
      }
      
      // Pass 2: Clean up any shifted rows (where Col B is a farmer ID instead of a name)
      lastRow = sh.getLastRow();
      if (lastRow > 1) {
        var dataRange = sh.getRange(2, 1, lastRow - 1, sh.getLastColumn());
        var rows = dataRange.getValues();
        var changed = false;
        
        for (var r = 0; r < rows.length; r++) {
          var row = rows[r];
          var colBVal = String(row[1] || "").trim();
          var colCVal = String(row[2] || "").trim().toUpperCase();
          
          if (colCVal && farmerMap.hasOwnProperty(colCVal)) {
            var name = farmerMap[colCVal];
            if (colBVal === "") {
              // Just backfill the name in-place
              Logger.log("reformatMilkCollections: Backfilling missing farmer name '" + name + "' at " + sh.getName() + " line " + (r + 2));
              row[1] = name;
              changed = true;
            }
          }
          
          var colBValUpper = colBVal.toUpperCase();
          // Check if Col B (index 1) matches a farmer ID format/entry, and Col C is not a farmer ID
          if (colBValUpper && farmerMap.hasOwnProperty(colBValUpper) && !farmerMap.hasOwnProperty(colCVal)) {
            var fid = colBValUpper;
            var name = farmerMap[fid] || fid;
            Logger.log("reformatMilkCollections: Found shifted row at " + sh.getName() + " line " + (r + 2) + " (Col B='" + row[1] + "', Col C='" + row[2] + "'). Inserting farmer name '" + name + "'...");
            
            // Insert name at index 1 (shifts farmer_id to index 2, date to index 3, etc.)
            row.splice(1, 0, name);
            
            // Truncate to match target sheet width
            rows[r] = row.slice(0, sh.getLastColumn());
            changed = true;
          }
        }
        
        if (changed) {
          Logger.log("reformatMilkCollections: Saving corrected rows to '" + sh.getName() + "'...");
          dataRange.setValues(rows);
          Logger.log("reformatMilkCollections: Saved successfully.");
        } else {
          Logger.log("reformatMilkCollections: No shifted rows detected in '" + sh.getName() + "'.");
        }
      }

      // Convert timestamps in Column N (Index 13) to time-only if needed
      lastRow = sh.getLastRow();
      if (lastRow > 1) {
        var timeRange = sh.getRange(2, 14, lastRow - 1, 1);
        var times = timeRange.getValues();
        var timeChanged = false;
        for (var r = 0; r < times.length; r++) {
          var colNVal = times[r][0];
          if (colNVal) {
            var colNStr = String(colNVal);
            if (colNStr.indexOf("T") !== -1 || colNVal instanceof Date) {
              try {
                var d = colNVal instanceof Date ? colNVal : new Date(colNStr);
                times[r][0] = Utilities.formatDate(d, tz, "hh:mm a");
                timeChanged = true;
              } catch(ex) {}
            }
          }
        }
        if (timeChanged) {
          timeRange.setValues(times);
        }
      }
    }
  } catch(e) {
    Logger.log("reformatMilkCollections error: " + e.toString());
    logErrorToSheets("reformatMilkCollections error: " + e.toString());
  }
}

function reformatPayments(ss) {
  try {
    if (!ss) {
      loadConfigFromProperties();
      ss = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
    }
    Logger.log("reformatPayments: Starting schema check...");
    var paySheet = ss.getSheetByName("Payments");
    if (!paySheet) {
      Logger.log("reformatPayments: Payments sheet not found. Skipping.");
      return;
    }
    var lastRow = paySheet.getLastRow();
    if (lastRow < 1) {
      Logger.log("reformatPayments: Payments sheet is empty. Skipping.");
      return;
    }
    
    var headerRange = paySheet.getRange(1, 1, 1, paySheet.getLastColumn());
    var header = headerRange.getValues()[0];
    
    var farmersSheet = ss.getSheetByName("Farmers");
    var farmerMap = {};
    if (farmersSheet) {
      var fd = farmersSheet.getDataRange().getValues();
      for (var f = 1; f < fd.length; f++) {
        var fid = String(fd[f][0] || "").trim().toUpperCase();
        if (fid) {
          farmerMap[fid] = fd[f][1] || fd[f][0];
        }
      }
      Logger.log("reformatPayments: Loaded " + Object.keys(farmerMap).length + " farmers from Farmers sheet.");
    }

    var farmerNameColIndex = header.indexOf("farmer_name");
    if (farmerNameColIndex === -1) {
      Logger.log("reformatPayments: Column 'farmer_name' is missing. Inserting at column C...");
      // Insert a new column C for farmer_name
      paySheet.insertColumnAfter(2);
      paySheet.getRange(1, 3).setValue("farmer_name").setFontWeight("bold");
      
      // Refresh header and lastRow
      lastRow = paySheet.getLastRow();
      header = paySheet.getRange(1, 1, 1, paySheet.getLastColumn()).getValues()[0];
      
      // Fill in farmer_name for all rows
      if (lastRow > 1) {
        var rowsRange = paySheet.getRange(2, 1, lastRow - 1, paySheet.getLastColumn());
        var rows = rowsRange.getValues();
        for (var r = 0; r < rows.length; r++) {
          var fid = String(rows[r][1] || "").trim().toUpperCase();
          rows[r][2] = farmerMap[fid] || rows[r][1] || fid;
        }
        rowsRange.setValues(rows);
      }
      Logger.log("reformatPayments: Column C inserted and backfilled.");
    }
    
    // Pass 2: Clean up any shifted rows in Payments (where Col C is a number instead of a name)
    lastRow = paySheet.getLastRow();
    if (lastRow > 1) {
      var rowsRange = paySheet.getRange(2, 1, lastRow - 1, paySheet.getLastColumn());
      var rows = rowsRange.getValues();
      var changed = false;
      for (var r = 0; r < rows.length; r++) {
        var row = rows[r];
        var fid = String(row[1] || "").trim().toUpperCase();
        var colCVal = row[2];
        
        if (fid && farmerMap.hasOwnProperty(fid)) {
          var name = farmerMap[fid];
          var colCStr = String(colCVal || "").trim();
          
          if (colCStr === "") {
            // Just backfill the name in-place
            Logger.log("reformatPayments: Backfilling missing farmer name '" + name + "' at line " + (r + 2));
            row[2] = name;
            changed = true;
          } else if (isShiftedValue(colCVal)) {
            // Shifted row! Splice name at index 2
            Logger.log("reformatPayments: Found shifted row at line " + (r + 2) + " (Col B='" + row[1] + "', Col C='" + row[2] + "'). Inserting farmer name '" + name + "'...");
            row.splice(2, 0, name);
            rows[r] = row.slice(0, paySheet.getLastColumn());
            changed = true;
          }
        }
      }
      if (changed) {
        Logger.log("reformatPayments: Saving corrected rows to Payments...");
        rowsRange.setValues(rows);
        Logger.log("reformatPayments: Saved successfully.");
      } else {
        Logger.log("reformatPayments: No shifted rows detected in Payments.");
      }
    }
  } catch(e) {
    Logger.log("reformatPayments error: " + e.toString());
    logErrorToSheets("reformatPayments error: " + e.toString());
  }
}

function reformatSales(ss) {
  try {
    if (!ss) {
      loadConfigFromProperties();
      ss = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
    }
    Logger.log("reformatSales: Starting schema check...");
    var sheets = ss.getSheets();
    var customersSheet = ss.getSheetByName("Customers");
    var customerMap = {};
    if (customersSheet) {
      var cd = customersSheet.getDataRange().getValues();
      for (var c = 1; c < cd.length; c++) {
        var cid = String(cd[c][0] || "").trim().toUpperCase();
        if (cid) {
          customerMap[cid] = cd[c][1] || cd[c][0];
        }
      }
      Logger.log("reformatSales: Loaded " + Object.keys(customerMap).length + " customers from Customers sheet.");
    }
    
    var salesSheet = ss.getSheetByName("Sales");
    if (!salesSheet) {
      Logger.log("reformatSales: Sales sheet not found. Skipping.");
      return;
    }
    var lastRow = salesSheet.getLastRow();
    if (lastRow < 1) return;
    
    var headerRange = salesSheet.getRange(1, 1, 1, salesSheet.getLastColumn());
    var header = headerRange.getValues()[0];
    Logger.log("reformatSales: Current headers = " + JSON.stringify(header));
    
    var customerNameColIndex = header.indexOf("customer_name");
    
    if (customerNameColIndex === -1) {
      Logger.log("reformatSales: Column 'customer_name' is missing. Inserting at column C...");
      // Insert new column at index 3 (Column C) for customer_name
      salesSheet.insertColumnAfter(2);
      salesSheet.getRange(1, 3).setValue("customer_name").setFontWeight("bold");
      
      // Refresh last row and header
      lastRow = salesSheet.getLastRow();
      header = salesSheet.getRange(1, 1, 1, salesSheet.getLastColumn()).getValues()[0];
      
      // Fill existing rows with customer name looked up by customer_id (which is at column 2 / index 1)
      if (lastRow > 1) {
        var dataRange = salesSheet.getRange(2, 1, lastRow - 1, salesSheet.getLastColumn());
        var rows = dataRange.getValues();
        for (var r = 0; r < rows.length; r++) {
          var cid = String(rows[r][1] || "").trim().toUpperCase(); // Column B is index 1
          rows[r][2] = customerMap[cid] || rows[r][1] || cid; // Write to Column C (index 2)
        }
        dataRange.setValues(rows);
      }
      Logger.log("reformatSales: Column C inserted and backfilled.");
    }
    
    // Make sure header formatting is correct
    salesSheet.getRange(1, 1).setValue("bill_id").setFontWeight("bold");
    salesSheet.getRange(1, 2).setValue("customer_id").setFontWeight("bold");
    salesSheet.getRange(1, 3).setValue("customer_name").setFontWeight("bold");
    
    // Pass 2: Clean up any shifted rows in Sales (where Col C is a date or something else instead of a name)
    lastRow = salesSheet.getLastRow();
    if (lastRow > 1) {
      var dataRange = salesSheet.getRange(2, 1, lastRow - 1, salesSheet.getLastColumn());
      var rows = dataRange.getValues();
      var changed = false;
      
      for (var r = 0; r < rows.length; r++) {
        var row = rows[r];
        var cid = String(row[1] || "").trim().toUpperCase();
        var colCVal = row[2];
        
        if (cid && customerMap.hasOwnProperty(cid)) {
          var name = customerMap[cid] || cid;
          var colCStr = String(colCVal || "").trim();
          
          if (colCStr === "") {
            // Just backfill the name in-place
            Logger.log("reformatSales: Backfilling missing customer name '" + name + "' at line " + (r + 2));
            row[2] = name;
            changed = true;
          } else if (isShiftedValue(colCVal)) {
            // Shifted row! Splice name at index 2
            Logger.log("reformatSales: Found shifted row at Sales line " + (r + 2) + " (Col B='" + row[1] + "', Col C='" + row[2] + "'). Inserting customer name '" + name + "'...");
            // Insert name at index 2 (shifts customer_id to index 3, date to index 4, etc.)
            row.splice(2, 0, name);
            
            // Truncate to match target sheet width
            rows[r] = row.slice(0, salesSheet.getLastColumn());
            changed = true;
          }
        }
      }
      
      if (changed) {
        Logger.log("reformatSales: Saving corrected rows to Sales...");
        dataRange.setValues(rows);
        Logger.log("reformatSales: Saved successfully.");
      } else {
        Logger.log("reformatSales: No shifted rows detected in Sales.");
      }
    }
  } catch(e) {
    Logger.log("reformatSales error: " + e.toString());
    logErrorToSheets("reformatSales error: " + e.toString());
  }
}

function reformatCustomerPayments(ss) {
  try {
    if (!ss) {
      loadConfigFromProperties();
      ss = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
    }
    Logger.log("reformatCustomerPayments: Starting schema check...");
    var paySheet = ss.getSheetByName("Payments");
    if (!paySheet) {
      Logger.log("reformatCustomerPayments: Payments sheet not found. Skipping.");
      return;
    }
    var lastRow = paySheet.getLastRow();
    if (lastRow < 1) return;
    
    var headerRange = paySheet.getRange(1, 1, 1, paySheet.getLastColumn());
    var header = headerRange.getValues()[0];
    Logger.log("reformatCustomerPayments: Current headers = " + JSON.stringify(header));
    
    var customersSheet = ss.getSheetByName("Customers");
    var customerMap = {};
    if (customersSheet) {
      var cd = customersSheet.getDataRange().getValues();
      for (var c = 1; c < cd.length; c++) {
        var cid = String(cd[c][0] || "").trim().toUpperCase();
        if (cid) {
          customerMap[cid] = cd[c][1] || cd[c][0];
        }
      }
    }

    var customerNameColIndex = header.indexOf("customer_name");
    if (customerNameColIndex === -1) {
      Logger.log("reformatCustomerPayments: Column 'customer_name' is missing. Inserting at column C...");
      // Insert a new column C for customer_name
      paySheet.insertColumnAfter(2);
      paySheet.getRange(1, 3).setValue("customer_name").setFontWeight("bold");
      
      // Refresh header and lastRow
      lastRow = paySheet.getLastRow();
      header = paySheet.getRange(1, 1, 1, paySheet.getLastColumn()).getValues()[0];
      
      // Fill in customer_name for all rows
      if (lastRow > 1) {
        var rowsRange = paySheet.getRange(2, 1, lastRow - 1, paySheet.getLastColumn());
        var rows = rowsRange.getValues();
        for (var r = 0; r < rows.length; r++) {
          var cid = String(rows[r][1] || "").trim().toUpperCase();
          rows[r][2] = customerMap[cid] || rows[r][1] || cid;
        }
        rowsRange.setValues(rows);
      }
      Logger.log("reformatCustomerPayments: Column C inserted and backfilled.");
    }
    
    // Pass 2: Clean up any shifted rows in Payments (where Col C is a number instead of a name)
    lastRow = paySheet.getLastRow();
    if (lastRow > 1) {
      var rowsRange = paySheet.getRange(2, 1, lastRow - 1, paySheet.getLastColumn());
      var rows = rowsRange.getValues();
      var changed = false;
      for (var r = 0; r < rows.length; r++) {
        var row = rows[r];
        var cid = String(row[1] || "").trim().toUpperCase();
        var colCVal = row[2];
        
        if (cid && customerMap.hasOwnProperty(cid)) {
          var name = customerMap[cid] || cid;
          var colCStr = String(colCVal || "").trim();
          
          if (colCStr === "") {
            // Just backfill the name in-place
            Logger.log("reformatCustomerPayments: Backfilling missing customer name '" + name + "' at line " + (r + 2));
            row[2] = name;
            changed = true;
          } else if (isShiftedValue(colCVal)) {
            // Shifted row! Splice name at index 2
            Logger.log("reformatCustomerPayments: Found shifted row at line " + (r + 2) + " (Col B='" + row[1] + "', Col C='" + row[2] + "'). Inserting customer name '" + name + "'...");
            row.splice(2, 0, name);
            rows[r] = row.slice(0, paySheet.getLastColumn());
            changed = true;
          }
        }
      }
      if (changed) {
        Logger.log("reformatCustomerPayments: Saving corrected rows to Payments...");
        rowsRange.setValues(rows);
        Logger.log("reformatCustomerPayments: Saved successfully.");
      } else {
        Logger.log("reformatCustomerPayments: No shifted rows detected in Payments.");
      }
    }
  } catch(e) {
    Logger.log("reformatCustomerPayments error: " + e.toString());
    logErrorToSheets("reformatCustomerPayments error: " + e.toString());
  }
}

/**
 * Manual trigger function to run migrations and view execution logs directly.
 * Choose this from the Run toolbar in Apps Script editor and click 'Run'.
 */
function runManualMigration() {
  Logger.log("🚀 STARTING MANUAL MIGRATION RUN...");
  loadConfigFromProperties();
  
  Logger.log("Collection Spreadsheet ID: " + CONFIG.COLLECTION_DB_ID);
  if (CONFIG.COLLECTION_DB_ID) {
    try {
      var ss = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
      Logger.log("Spreadsheet successfully opened: " + ss.getName());
      
      Logger.log("--- Phase 1: Reformatting Milk Collections ---");
      reformatMilkCollections(ss);
      
      Logger.log("--- Phase 2: Reformatting Payments ---");
      reformatPayments(ss);
    } catch(e) {
      Logger.log("❌ ERROR during Collection DB run: " + e.toString());
    }
  } else {
    Logger.log("⚠️ COLLECTION_DB_ID is not configured.");
  }
  
  Logger.log("Customer Spreadsheet ID: " + CONFIG.CUSTOMER_DB_ID);
  if (CONFIG.CUSTOMER_DB_ID) {
    try {
      var ssCust = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
      Logger.log("Spreadsheet successfully opened: " + ssCust.getName());
      
      Logger.log("--- Phase 3: Reformatting Sales ---");
      reformatSales(ssCust);
      
      Logger.log("--- Phase 4: Reformatting Customer Payments ---");
      reformatCustomerPayments(ssCust);
    } catch(e) {
      Logger.log("❌ ERROR during Customer DB run: " + e.toString());
    }
  } else {
    Logger.log("⚠️ CUSTOMER_DB_ID is not configured.");
  }
  
  Logger.log("🏁 MANUAL MIGRATION COMPLETED SUCCESSFULLY!");
}

/**
 * Ensures the Farmers sheet has a payment_status column (col 8).
 * Adds it if missing and fills existing rows. Also fixes any negative current_due values.
 */
function ensureFarmerStatusColumn(ss) {
  try {
    if (!ss) {
      loadConfigFromProperties();
      ss = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
    }
    var sheet = ss.getSheetByName("Farmers");
    if (!sheet) return;
    var lastCol = sheet.getLastColumn();
    var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
    var statusColIndex = headers.indexOf("payment_status"); // 0-based
    
    // Add header if missing
    if (statusColIndex === -1) {
      var newCol = lastCol + 1;
      sheet.getRange(1, newCol).setValue("payment_status").setFontWeight("bold");
      statusColIndex = newCol - 1; // 0-based
    }
    
    var lastRow = sheet.getLastRow();
    if (lastRow <= 1) return;
    
    // Fix current_due (col 6, 1-based) and fill payment_status
    var dataRange = sheet.getRange(2, 1, lastRow - 1, Math.max(lastCol, statusColIndex + 1));
    var data = dataRange.getValues();
    
    for (var i = 0; i < data.length; i++) {
      var due = parseFloat(data[i][5] || 0);
      if (isNaN(due)) due = 0;
      // Fix negative dues
      if (due < 0) due = 0;
      data[i][5] = due;
      data[i][statusColIndex] = due <= 0 ? "\u2705 Paid" : "\u23f3 Pending";
    }
    dataRange.setValues(data);
  } catch(e) {
    logErrorToSheets("ensureFarmerStatusColumn error: " + e.toString());
  }
}

/**
 * Load settings (spreadsheets mapping and credentials) from Master DB sheet
 */
function loadSettingsFromSheets() {
  if (!CONFIG.MASTER_DB_ID) return;
  try {
    var ss = SpreadsheetApp.openById(CONFIG.MASTER_DB_ID);
    var sheet = ss.getSheetByName("Settings");
    if (!sheet) return;
    var data = sheet.getDataRange().getValues();
    for (var i = 1; i < data.length; i++) {
      var key = data[i][0];
      var val = data[i][1];
      if (CONFIG.hasOwnProperty(key)) {
        CONFIG[key] = val;
      }
    }
  } catch(e) {}
}

function getSettingsTable() {
  var props = PropertiesService.getScriptProperties();
  var settings = {
    baseRate: parseFloat(props.getProperty("baseRate") || props.getProperty("BASE_RATE") || "8.5"),
    businessName: props.getProperty("businessName") || props.getProperty("BUSINESS_NAME") || "Gaudai AI Dairy",
    adminMobile: props.getProperty("adminMobile") || "",
    whatsappPhoneId: props.getProperty("whatsappPhoneId") || props.getProperty("WHATSAPP_PHONE_ID") || CONFIG.WHATSAPP_PHONE_ID || "",
    dueReminderFreq: parseInt(props.getProperty("dueReminderFreq") || "2")
  };
  
  // If baseRate is default or keys are missing, we can try to sync from sheet once
  if (!props.getProperty("SETTINGS_CACHED") && CONFIG.MASTER_DB_ID) {
    try {
      var ss = SpreadsheetApp.openById(CONFIG.MASTER_DB_ID);
      var sheet = ss.getSheetByName("Settings");
      if (sheet) {
        var data = sheet.getDataRange().getValues();
        var migrationProps = {};
        for (var i = 1; i < data.length; i++) {
          var key = data[i][0];
          var val = data[i][1];
          if (key === 'whatsappToken' || key === 'WHATSAPP_TOKEN') continue; // Never read token to settings
          if (key === 'baseRate') { settings.baseRate = parseFloat(val); migrationProps['baseRate'] = String(val); }
          else if (key === 'businessName') { settings.businessName = val; migrationProps['businessName'] = String(val); }
          else if (key === 'adminMobile') { settings.adminMobile = val; migrationProps['adminMobile'] = String(val); }
          else if (key === 'dueReminderFreq') { settings.dueReminderFreq = parseInt(val); migrationProps['dueReminderFreq'] = String(val); }
          else if (key === 'whatsappPhoneId') { settings.whatsappPhoneId = val; migrationProps['whatsappPhoneId'] = String(val); }
        }
        migrationProps["SETTINGS_CACHED"] = "true";
        props.setProperties(migrationProps);
      }
    } catch(e) {}
  }
  
  return settings;
}

function updateSettingsTable(requestData) {
  var masterId = CONFIG.MASTER_DB_ID;
  if (!masterId) {
    return { success: false, error: "Master spreadsheet not configured." };
  }

  // Allowed settings keys ONLY (never accept whatsappToken or spreadsheet IDs)
  var ALLOWED_SETTINGS_KEYS = ['baseRate', 'businessName', 'adminMobile', 'dueReminderFreq', 'whatsappPhoneId'];
  var filteredData = {};
  for (var i = 0; i < ALLOWED_SETTINGS_KEYS.length; i++) {
    var k = ALLOWED_SETTINGS_KEYS[i];
    if (requestData[k] !== undefined && requestData[k] !== null) {
      filteredData[k] = requestData[k];
    }
  }

  // Update properties memory
  var props = PropertiesService.getScriptProperties();
  for (var key in filteredData) {
    props.setProperty(key, String(filteredData[key]));
  }

  if (filteredData.baseRate !== undefined) props.setProperty("BASE_RATE", String(filteredData.baseRate));
  if (filteredData.businessName !== undefined) props.setProperty("BUSINESS_NAME", String(filteredData.businessName));
  if (filteredData.whatsappPhoneId !== undefined) props.setProperty("WHATSAPP_PHONE_ID", String(filteredData.whatsappPhoneId));

  // Write allowed settings to spreadsheet Settings sheet
  try {
    var ss = SpreadsheetApp.openById(masterId);
    var sheet = ss.getSheetByName("Settings");
    if (!sheet) {
      createSheetIfMissing(ss, "Settings", ["key", "value"]);
      sheet = ss.getSheetByName("Settings");
    }
    sheet.clear();
    sheet.appendRow(["key", "value"]);
    for (var sk in filteredData) {
      sheet.appendRow([sk, filteredData[sk]]);
    }
  } catch(e) {}

  props.setProperty("SETTINGS_CACHED", "true");
  return { success: true, message: "Settings saved successfully" };
}

// --- FARMERS IMPLEMENTATION ---
function registerFarmer(data) {
  var ss = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
  var sheet = ss.getSheetByName("Farmers");
  // Ensure payment_status column exists on existing sheet
  ensureFarmerStatusColumn(ss);
  if (data.farmer_id && findRowByColumnValue(sheet, 0, data.farmer_id) !== -1) {
    return {
      success: true,
      recovered: true,
      message: "Farmer already registered",
      data: { farmer_id: data.farmer_id }
    };
  }
  var rows = sheet.getDataRange().getValues();
  var maxId = 0;
  for (var i = 1; i < rows.length; i++) {
    var fid = rows[i][0];
    if (fid) {
      var num = parseInt(fid.replace(/\D/g, ""), 10);
      if (!isNaN(num) && num > maxId) {
        maxId = num;
      }
    }
  }
  var farmerId = data.farmer_id || ("F-" + String(maxId + 1).padStart(2, '0'));
  var initialDue = Math.max(0, parseSafeFloat(data.current_due) || 0);

  sheet.appendRow([
    farmerId,
    data.name,
    data.mobile,
    data.address || "",
    data.milk_type,
    initialDue,
    data.created_at || new Date().toISOString(),
    initialDue <= 0 ? "\u2705 Paid" : "\u23f3 Pending"
  ]);

  return { success: true, message: "Farmer registered successfully", data: { farmer_id: farmerId } };
}

function updateFarmer(data) {
  var ss = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
  var sheet = ss.getSheetByName("Farmers");
  var farmerId = data.farmer_id;
  var updates = data.data || data;
  var rows = sheet.getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(farmerId)) {
      if (updates.hasOwnProperty('name') && updates.name !== undefined) {
        sheet.getRange(i + 1, 2).setValue(updates.name);
      }
      if (updates.hasOwnProperty('mobile') && updates.mobile !== undefined) {
        sheet.getRange(i + 1, 3).setValue(updates.mobile);
      }
      if (updates.hasOwnProperty('address') && updates.address !== undefined) {
        sheet.getRange(i + 1, 4).setValue(updates.address);
      }
      if (updates.hasOwnProperty('milk_type') && updates.milk_type !== undefined) {
        sheet.getRange(i + 1, 5).setValue(updates.milk_type);
      }
      return { success: true, message: "Farmer updated", data: { farmer_id: farmerId } };
    }
  }
  return { success: false, retryable: false, error: "Farmer not found." };
}

function getFarmerList() {
  var ss = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
  // NOTE: ensureFarmerStatusColumn removed from hot path — run via runManualMigration() instead
  var sheet = ss.getSheetByName("Farmers");
  var values = sheet.getDataRange().getValues();
  var list = [];
  for (var i = 1; i < values.length; i++) {
    var due = Math.max(0, parseSafeFloat(values[i][5]));
    list.push({
      farmer_id: values[i][0],
      name: values[i][1],
      mobile: values[i][2],
      address: values[i][3],
      milk_type: values[i][4],
      current_due: due,
      created_at: values[i][6] || new Date().toISOString(),
      payment_status: values[i][7] || (due <= 0 ? "\u2705 Paid" : "\u23f3 Pending")
    });
  }
  return { success: true, data: list };
}

function addMilkCollection(data, eventId) {
  var ss = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
  var colSheet = ss.getSheetByName("Milk_Collections");

  var qty = parseSafeFloat(data.quantity);
  var fatVal = parseSafeFloat(data.fat);
  var rateVal = parseSafeFloat(data.calculated_rate);
  var totalVal = parseSafeFloat(data.total_amount);
  var paidVal = parseSafeFloat(data.paid_amount);
  var dueVal = parseSafeFloat(data.due_amount);

  var status = dueVal <= 0 ? 'Paid' : (paidVal > 0 ? 'Partial' : 'Pending');

  // Lookup farmer name
  var farmerName = getFarmerNameById(ss, data.farmer_id);
  // Time only in IST
  var timeOnly = Utilities.formatDate(new Date(), "Asia/Kolkata", "hh:mm a");

  // Generate/receive deterministic entry_id and operation ID
  var entryId = data.entry_id || ("E" + Date.now());
  var opId = eventId ? (String(eventId) + ":addMilkCollection") : entryId;
  var recovered = false;

  // Step 1: Plan target_farmer_due in Financial_Operations BEFORE mutating sheets (preserves opening balances)
  var existingOp = findFinancialOp(ss, opId);
  var targetFarmerDue;
  if (existingOp && existingOp.details && existingOp.details.target_farmer_due !== undefined) {
    targetFarmerDue = existingOp.details.target_farmer_due;
    recovered = true;
  } else {
    var farmerDueBefore = getFarmerCurrentDue(ss, data.farmer_id);
    targetFarmerDue = Math.round(Math.max(0, farmerDueBefore + dueVal) * 100) / 100;
    appendFinancialOp(ss, {
      op_id: opId,
      event_id: eventId || "",
      op_type: "addMilkCollection",
      entity_id: data.farmer_id,
      amount: totalVal,
      status: "PLANNED",
      details: {
        entry_id: entryId,
        due_amount: dueVal,
        paid_amount: paidVal,
        target_farmer_due: targetFarmerDue
      }
    });
  }

  // Step 2: Append collection row (idempotent by entry_id in Milk_Collections)
  if (data.entry_id && findRowByColumnValue(colSheet, 0, data.entry_id) !== -1) {
    recovered = true;
  } else {
    var rowData = [
      entryId,
      farmerName,
      data.farmer_id,
      data.date,
      data.milk_type,
      qty,
      fatVal,
      parseSafeFloat(data.snf) || 8.5,
      rateVal,
      totalVal,
      paidVal,
      dueVal,
      status,
      timeOnly
    ];
    colSheet.appendRow(rowData);
  }

  // Step 3: Sync to daily spreadsheet (syncCollectionToDaily is idempotent by entry_id)
  try {
    syncCollectionToDaily({
      entry_id: entryId,
      farmer_name: farmerName,
      farmer_id: data.farmer_id,
      date: data.date,
      milk_type: data.milk_type,
      quantity: qty,
      fat: fatVal,
      snf: parseSafeFloat(data.snf) || 8.5,
      calculated_rate: rateVal,
      total_amount: totalVal,
      paid_amount: paidVal,
      due_amount: dueVal,
      status: status,
      time: timeOnly
    });
  } catch(dailyErr) {
    logErrorToSheets("Daily spreadsheet sync error (addMilkCollection): " + dailyErr.toString());
  }

  // Step 4: Idempotent target-state balance write (preserves opening balances & manual adjustments)
  setFarmerDueValue(ss, data.farmer_id, targetFarmerDue);

  // Step 5: Log initial payment to Payments sheet if paid amount > 0 (idempotent by PAY-<entryId>)
  if (paidVal > 0) {
    try {
      var paySheet = ss.getSheetByName("Payments");
      if (paySheet) {
        var initPayId = data.entry_id ? ("PAY-" + data.entry_id) : ("PAY-" + Date.now());
        if (findRowByColumnValue(paySheet, 0, initPayId) === -1) {
          paySheet.appendRow([
            initPayId,
            data.farmer_id,
            farmerName,
            paidVal,
            data.date || new Date().toISOString().split('T')[0],
            "Initial payment from " + farmerName + " on " + data.date,
            timeOnly
          ]);
        }
      }
    } catch(e) {
      logErrorToSheets("Failed to write initial payment to Payments sheet: " + e.toString());
    }
  }

  // Step 6: Mark Financial_Operations row COMPLETED
  markFinancialOpCompleted(ss, opId);

  // Step 7: Trigger WhatsApp Message only on fresh execution (never re-send during recovery)
  if (!recovered && !hasStepCompleted(eventId, 'whatsapp_receipt')) {
    try {
      sendWhatsAppReceipt(data);
    } catch(e) {}
    markStepCompleted(eventId, 'whatsapp_receipt');
  }

  return { 
    success: true,
    recovered: recovered,
    message: "Milk collection saved successfully",
    data: {
      entry_id: entryId,
      farmer_name: farmerName,
      farmer_id: data.farmer_id,
      date: data.date,
      milk_type: data.milk_type,
      quantity: qty,
      fat: fatVal,
      snf: parseSafeFloat(data.snf) || 8.5,
      calculated_rate: rateVal,
      total_amount: totalVal,
      paid_amount: paidVal,
      due_amount: dueVal,
      status: status,
      time: timeOnly
    }
  };
}

function getCollectionEntries() {
  var ss = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
  // NOTE: reformatMilkCollections + reformatPayments removed from hot path — run via runManualMigration() instead
  var sheet = ss.getSheetByName("Milk_Collections");
  var values = sheet.getDataRange().getValues();
  var list = [];
  for (var i = values.length - 1; i >= 1; i--) {
    var rawDate = values[i][3];
    var formattedDate = "";
    if (rawDate) {
      if (rawDate instanceof Date) {
        formattedDate = Utilities.formatDate(rawDate, Session.getScriptTimeZone(), "yyyy-MM-dd");
      } else {
        formattedDate = String(rawDate).split('T')[0];
      }
    }
    list.push({
      entry_id: values[i][0],
      farmer_name: values[i][1],
      farmer_id: values[i][2],
      date: formattedDate,
      milk_type: values[i][4],
      quantity: parseSafeFloat(values[i][5]),
      fat: parseSafeFloat(values[i][6]),
      snf: parseSafeFloat(values[i][7]),
      calculated_rate: parseSafeFloat(values[i][8]),
      total_amount: parseSafeFloat(values[i][9]),
      paid_amount: parseSafeFloat(values[i][10]),
      due_amount: parseSafeFloat(values[i][11]),
      status: values[i][12],
      time: values[i][13] || ""
    });
  }
  return { success: true, data: list };
}

function markFarmerPaid(entryId, amountCleared, paymentId, eventId) {
  var ss = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
  var colSheet = ss.getSheetByName("Milk_Collections");
  var opId = paymentId || (eventId ? (String(eventId) + ":markFarmerPaid") : ("FPAY-" + Date.now()));
  var recovered = false;

  // Step 1: Plan target state in co-located Financial_Operations BEFORE mutating Milk_Collections
  var existingOp = findFinancialOp(ss, opId);
  var plan = null;
  if (existingOp && existingOp.details && existingOp.details.matched_entry_id) {
    plan = existingOp.details;
    recovered = true;
  } else {
    var colData = colSheet.getDataRange().getValues();
    for (var i = 1; i < colData.length; i++) {
      var rowFarmerId = String(colData[i][2] || "");
      var matchFound = (rowFarmerId === entryId) || (String(colData[i][0] || "") === entryId);
      if (!matchFound) continue;

      var farmerId = String(colData[i][2]);
      var due = parseSafeFloat(colData[i][11]);
      var currentPaid = parseSafeFloat(colData[i][10]);
      if (due <= 0) continue;

      var amtVal = amountCleared !== undefined && amountCleared !== null ? parseSafeFloat(amountCleared) : due;
      if (amtVal > due) amtVal = due;

      var targetPaid = Math.round((currentPaid + amtVal) * 100) / 100;
      var targetDue = Math.round(Math.max(0, due - amtVal) * 100) / 100;
      var targetStatus = targetDue <= 0 ? "Paid" : "Partial";
      var rawDate = colData[i][3];
      var entryDate = rawDate instanceof Date
        ? Utilities.formatDate(rawDate, Session.getScriptTimeZone(), "yyyy-MM-dd")
        : String(rawDate || "").split('T')[0];

      var farmerDueBefore = getFarmerCurrentDue(ss, farmerId);
      var targetFarmerDue = Math.round(Math.max(0, farmerDueBefore - amtVal) * 100) / 100;

      plan = {
        matched_entry_id: String(colData[i][0]),
        farmer_id: farmerId,
        entry_date: entryDate,
        amt_val: amtVal,
        target_paid: targetPaid,
        target_due: targetDue,
        target_status: targetStatus,
        target_farmer_due: targetFarmerDue
      };

      appendFinancialOp(ss, {
        op_id: opId,
        event_id: eventId || "",
        op_type: "markFarmerPaid",
        entity_id: farmerId,
        amount: amtVal,
        status: "PLANNED",
        details: plan
      });
      break;
    }
  }

  if (plan && plan.matched_entry_id) {
    // Step 2: Apply idempotent target state to Milk_Collections (never relative +=/-=)
    var rowIdx = findRowByColumnValue(colSheet, 0, plan.matched_entry_id);
    if (rowIdx !== -1) {
      colSheet.getRange(rowIdx + 1, 11).setValue(plan.target_paid);
      colSheet.getRange(rowIdx + 1, 12).setValue(plan.target_due);
      colSheet.getRange(rowIdx + 1, 13).setValue(plan.target_status);
    }

    // Step 3: Sync idempotent target state to daily spreadsheet
    try {
      updateDailySpreadsheetRow(plan.matched_entry_id, plan.entry_date, {
        paid_amount: plan.target_paid,
        due_amount: plan.target_due,
        status: plan.target_status
      });
    } catch(dailyErr) {
      logErrorToSheets("Daily spreadsheet sync error (markFarmerPaid): " + dailyErr.toString());
    }

    // Step 4: Idempotent target-state update of Farmers.current_due (preserves opening balances)
    setFarmerDueValue(ss, plan.farmer_id, plan.target_farmer_due);

    // Step 5: Log payment to Payments sheet (idempotent by opId)
    try {
      var paySheet = ss.getSheetByName("Payments");
      if (paySheet && findRowByColumnValue(paySheet, 0, opId) === -1) {
        var farmerName = getFarmerNameById(ss, plan.farmer_id);
        paySheet.appendRow([
          opId,
          plan.farmer_id,
          farmerName,
          plan.amt_val,
          new Date().toISOString().split('T')[0],
          "Cleared due for farmer " + farmerName,
          Utilities.formatDate(new Date(), "Asia/Kolkata", "hh:mm a")
        ]);
      }
    } catch(e) {
      logErrorToSheets("Failed to write to Payments sheet: " + e.toString());
    }

    // Step 6: Mark Financial_Operations row COMPLETED
    markFinancialOpCompleted(ss, opId);
  }

  return { success: true, recovered: recovered, message: "Cleared successfully" };
}

// --- CUSTOMERS DB IMPLEMENTATION ---
function addCustomer(data) {
  var ss = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
  var sheet = ss.getSheetByName("Customers");
  if (data.customer_id && findRowByColumnValue(sheet, 0, data.customer_id) !== -1) {
    return {
      success: true,
      recovered: true,
      message: "Customer already exists",
      data: { customer_id: data.customer_id }
    };
  }
  var rows = sheet.getDataRange().getValues();
  var maxId = 0;
  for (var i = 1; i < rows.length; i++) {
    var cid = rows[i][0];
    if (cid) {
      var num = parseInt(cid.replace(/\D/g, ""), 10);
      if (!isNaN(num) && num > maxId) {
        maxId = num;
      }
    }
  }
  var customerId = data.customer_id || ("c-" + String(maxId + 1).padStart(2, '0'));

  sheet.appendRow([
    customerId,
    data.shop_name,
    data.owner_name,
    data.mobile,
    data.address || "",
    parseSafeFloat(data.current_due) || 0,
    data.created_at || new Date().toISOString()
  ]);
  return { success: true, message: "Customer added", data: { customer_id: customerId } };
}

function updateCustomer(data) {
  var ss = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
  var sheet = ss.getSheetByName("Customers");
  var customerId = data.customer_id;
  var updates = data.data || data;
  var rows = sheet.getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === String(customerId)) {
      if (updates.hasOwnProperty('shop_name') && updates.shop_name !== undefined) {
        sheet.getRange(i + 1, 2).setValue(updates.shop_name);
      }
      if (updates.hasOwnProperty('owner_name') && updates.owner_name !== undefined) {
        sheet.getRange(i + 1, 3).setValue(updates.owner_name);
      }
      if (updates.hasOwnProperty('mobile') && updates.mobile !== undefined) {
        sheet.getRange(i + 1, 4).setValue(updates.mobile);
      }
      if (updates.hasOwnProperty('address') && updates.address !== undefined) {
        sheet.getRange(i + 1, 5).setValue(updates.address);
      }
      return { success: true, message: "Customer updated", data: { customer_id: customerId } };
    }
  }
  return { success: false, retryable: false, error: "Customer not found." };
}

function getCustomerList() {
  var ss = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
  var sheet = ss.getSheetByName("Customers");
  var values = sheet.getDataRange().getValues();
  var list = [];
  for (var i = 1; i < values.length; i++) {
    list.push({
      customer_id: values[i][0],
      shop_name: values[i][1],
      owner_name: values[i][2],
      mobile: values[i][3],
      address: values[i][4],
      current_due: parseSafeFloat(values[i][5]),
      created_at: values[i][6] || new Date().toISOString()
    });
  }
  return { success: true, data: list };
}

function getProductList() {
  var ss = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
  var sheet = ss.getSheetByName("Products");
  var values = sheet.getDataRange().getValues();
  var list = [];
  for (var i = 1; i < values.length; i++) {
    list.push({
      product_id: values[i][0],
      product_name: values[i][1],
      category: values[i][2],
      unit_price: parseSafeFloat(values[i][3]),
      status: values[i][4],
      updated_at: values[i][5] || new Date().toISOString()
    });
  }
  return { success: true, data: list };
}

function addProduct(data) {
  var ss = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
  var sheet = ss.getSheetByName("Products");
  if (data.product_id && findRowByColumnValue(sheet, 0, data.product_id) !== -1) {
    return {
      success: true,
      recovered: true,
      data: {
        product_id: data.product_id,
        product_name: data.product_name,
        category: data.category,
        unit_price: data.unit_price,
        status: data.status || "Active"
      }
    };
  }
  var rows = sheet.getDataRange().getValues();
  var productId = data.product_id || ("P" + String(rows.length).padStart(3, '0'));

  sheet.appendRow([
    productId,
    data.product_name,
    data.category,
    data.unit_price,
    data.status || "Active",
    data.updated_at || new Date().toISOString()
  ]);
  return { success: true, data: { product_id: productId, product_name: data.product_name, category: data.category, unit_price: data.unit_price, status: data.status || "Active" } };
}

function updateProduct(productId, data, newProductId) {
  var ss = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
  var sheet = ss.getSheetByName("Products");
  var val = sheet.getDataRange().getValues();
  for (var i = 1; i < val.length; i++) {
    if (val[i][0] === productId) {
      if (newProductId && newProductId !== productId) {
        sheet.getRange(i + 1, 1).setValue(newProductId);
      }
      if (data.hasOwnProperty('product_name')) {
        sheet.getRange(i + 1, 2).setValue(data.product_name);
      }
      if (data.hasOwnProperty('category')) {
        sheet.getRange(i + 1, 3).setValue(data.category);
      }
      if (data.hasOwnProperty('unit_price')) {
        sheet.getRange(i + 1, 4).setValue(data.unit_price);
      }
      if (data.hasOwnProperty('status')) {
        sheet.getRange(i + 1, 5).setValue(data.status);
      }
      sheet.getRange(i + 1, 6).setValue(new Date().toISOString());
      break;
    }
  }
  return { success: true };
}

function deleteProduct(productId) {
  var ss = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
  var sheet = ss.getSheetByName("Products");
  var val = sheet.getDataRange().getValues();
  for (var i = 1; i < val.length; i++) {
    if (val[i][0] === productId) {
      sheet.deleteRow(i + 1);
      break;
    }
  }
  return { success: true };
}

function addSale(data, eventId) {
  var ss = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
  var salesSheet = ss.getSheetByName("Sales");
  var billId = data.bill_id || ("B" + Date.now());
  var opId = eventId ? (String(eventId) + ":addSale") : billId;

  var totalVal = parseSafeFloat(data.total_amount);
  var paidVal = parseSafeFloat(data.paid_amount);
  var dueVal = parseSafeFloat(data.due_amount);

  var status = dueVal <= 0 ? 'Paid' : (paidVal > 0 ? 'Partial' : 'Pending');
  var customerName = getCustomerNameById(ss, data.customer_id);
  var recovered = false;

  // Step 1: Plan target_customer_due in Financial_Operations BEFORE mutating Sales or Customers (preserves opening balances)
  var existingOp = findFinancialOp(ss, opId);
  var targetCustomerDue;
  if (existingOp && existingOp.details && existingOp.details.target_customer_due !== undefined) {
    targetCustomerDue = existingOp.details.target_customer_due;
    recovered = true;
  } else {
    var custDueBefore = getCustomerCurrentDue(ss, data.customer_id);
    targetCustomerDue = Math.round(Math.max(0, custDueBefore + dueVal) * 100) / 100;
    appendFinancialOp(ss, {
      op_id: opId,
      event_id: eventId || "",
      op_type: "addSale",
      entity_id: data.customer_id,
      amount: totalVal,
      status: "PLANNED",
      details: {
        bill_id: billId,
        due_amount: dueVal,
        paid_amount: paidVal,
        target_customer_due: targetCustomerDue
      }
    });
  }

  // Step 2: Append Sales row (idempotent by bill_id in Sales)
  if (data.bill_id && findRowByColumnValue(salesSheet, 0, data.bill_id) !== -1) {
    recovered = true;
  } else {
    var rowData = [
      billId,
      data.customer_id,
      customerName,
      data.date,
      totalVal,
      paidVal,
      dueVal,
      status,
      new Date().toISOString()
    ];
    salesSheet.appendRow(rowData);
  }

  // Step 3: Idempotent target-state balance write (preserves opening balances & manual adjustments)
  setCustomerDueValue(ss, data.customer_id, targetCustomerDue);

  // Step 4: Mark Financial_Operations row COMPLETED
  markFinancialOpCompleted(ss, opId);

  return { 
    success: true,
    recovered: recovered,
    data: {
      bill_id: billId,
      customer_id: data.customer_id,
      customer_name: customerName,
      date: data.date,
      items: data.items,
      total_amount: totalVal,
      paid_amount: paidVal,
      due_amount: dueVal,
      status: status,
      timestamp: new Date().toISOString()
    }
  };
}

function recordPayment(customerId, amount, paymentId, eventId) {
  var ss = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
  var salesSheet = ss.getSheetByName("Sales");
  var paySheet = ss.getSheetByName("Payments");
  var amtVal = parseSafeFloat(amount);
  var opId = paymentId || (eventId ? (String(eventId) + ":recordPayment") : ("PAY" + Date.now()));
  var recovered = false;

  // Step 1: Plan FIFO target states & target_customer_due in Financial_Operations BEFORE mutating Sales or Customers
  var existingOp = findFinancialOp(ss, opId);
  var allocations = [];
  var targetCustomerDue;
  if (existingOp && existingOp.details && Array.isArray(existingOp.details.allocations)) {
    allocations = existingOp.details.allocations;
    targetCustomerDue = existingOp.details.target_customer_due !== undefined
      ? existingOp.details.target_customer_due
      : Math.round(Math.max(0, getCustomerCurrentDue(ss, customerId) - amtVal) * 100) / 100;
    recovered = true;
  } else {
    var custDueBefore = getCustomerCurrentDue(ss, customerId);
    targetCustomerDue = Math.round(Math.max(0, custDueBefore - amtVal) * 100) / 100;
    var salesData = salesSheet.getDataRange().getValues();
    var remainingPayment = amtVal;
    for (var j = 1; j < salesData.length; j++) {
      if (remainingPayment <= 0) break;
      var rowCustomerId = String(salesData[j][1]);
      var rowStatus = String(salesData[j][7]);
      if (rowCustomerId === customerId && rowStatus !== "Paid") {
        var rowPaid = parseSafeFloat(salesData[j][5]);
        var rowDue = parseSafeFloat(salesData[j][6]);
        if (rowDue <= 0) continue;

        var paymentApplied = Math.min(rowDue, remainingPayment);
        var newPaid = Math.round((rowPaid + paymentApplied) * 100) / 100;
        var newDue = Math.round(Math.max(0, rowDue - paymentApplied) * 100) / 100;
        var newStatus = newDue <= 0 ? "Paid" : "Partial";

        allocations.push({
          bill_id: String(salesData[j][0]),
          applied: paymentApplied,
          target_paid: newPaid,
          target_due: newDue,
          target_status: newStatus
        });
        remainingPayment = Math.round((remainingPayment - paymentApplied) * 100) / 100;
      }
    }

    appendFinancialOp(ss, {
      op_id: opId,
      event_id: eventId || "",
      op_type: "recordPayment",
      entity_id: customerId,
      amount: amtVal,
      status: "PLANNED",
      details: { allocations: allocations, target_customer_due: targetCustomerDue }
    });
  }

  // Step 2: Apply idempotent target states to Sales rows
  for (var k = 0; k < allocations.length; k++) {
    var alloc = allocations[k];
    var saleRowIdx = findRowByColumnValue(salesSheet, 0, alloc.bill_id);
    if (saleRowIdx !== -1) {
      salesSheet.getRange(saleRowIdx + 1, 6).setValue(alloc.target_paid);
      salesSheet.getRange(saleRowIdx + 1, 7).setValue(alloc.target_due);
      salesSheet.getRange(saleRowIdx + 1, 8).setValue(alloc.target_status);
    }
  }

  // Step 3: Append payment history row (idempotent by opId)
  if (paySheet && findRowByColumnValue(paySheet, 0, opId) === -1) {
    var customerName = getCustomerNameById(ss, customerId);
    paySheet.appendRow([
      opId,
      customerId,
      customerName,
      amtVal,
      new Date().toISOString().split('T')[0],
      new Date().toISOString()
    ]);
  }

  // Step 4: Idempotent target-state update of Customers.current_due (preserves opening balances)
  setCustomerDueValue(ss, customerId, targetCustomerDue);

  // Step 5: Mark Financial_Operations row COMPLETED
  markFinancialOpCompleted(ss, opId);

  return {
    success: true,
    recovered: recovered,
    data: { payment_id: opId, customer_id: customerId }
  };
}

function recordRefund(data, eventId) {
  var ss = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
  createSheetIfMissing(ss, "Refunds", [
    "refund_id",
    "payment_id",
    "customer_id",
    "amount",
    "refund_method",
    "external_reference",
    "status",
    "confirmed_at",
    "notes"
  ]);
  var refundSheet = ss.getSheetByName("Refunds");
  var refundId = data.refund_id || data.event_id || ("REF-" + Date.now());
  var opId = data.refund_id || (eventId ? (String(eventId) + ":recordRefund") : refundId);
  var amtVal = parseSafeFloat(data.amount);
  var recovered = false;

  if (findRowByColumnValue(refundSheet, 0, refundId) !== -1) {
    recovered = true;
  } else {
    refundSheet.appendRow([
      refundId,
      data.payment_id || "",
      data.customer_id || "",
      amtVal,
      data.refund_method || "",
      data.external_reference || "",
      data.status || "Refunded",
      data.confirmed_at || new Date().toISOString(),
      data.notes || ""
    ]);
  }

  appendFinancialOp(ss, {
    op_id: opId,
    event_id: eventId || "",
    op_type: "recordRefund",
    entity_id: data.customer_id || "",
    amount: amtVal,
    status: "COMPLETED",
    details: { refund_id: refundId, payment_id: data.payment_id || "" }
  });
  markFinancialOpCompleted(ss, opId);

  return {
    success: true,
    recovered: recovered,
    message: recovered ? "Refund already recorded" : "Refund recorded successfully",
    data: {
      refund_id: refundId,
      payment_id: data.payment_id || "",
      customer_id: data.customer_id || "",
      amount: amtVal
    }
  };
}

function getSalesHistory() {
  var ss = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
  // NOTE: reformatSales + reformatCustomerPayments removed from hot path — run via runManualMigration() instead
  var sheet = ss.getSheetByName("Sales");
  var values = sheet.getDataRange().getValues();
  var list = [];
  for (var i = values.length - 1; i >= 1; i--) {
    var rawDate = values[i][3];
    var formattedDate = "";
    if (rawDate) {
      if (rawDate instanceof Date) {
        formattedDate = Utilities.formatDate(rawDate, Session.getScriptTimeZone(), "yyyy-MM-dd");
      } else {
        formattedDate = String(rawDate).split('T')[0];
      }
    }
    list.push({
      bill_id: values[i][0],
      customer_id: values[i][1],
      customer_name: values[i][2],
      date: formattedDate,
      total_amount: parseSafeFloat(values[i][4]),
      paid_amount: parseSafeFloat(values[i][5]),
      due_amount: parseSafeFloat(values[i][6]),
      status: values[i][7]
    });
  }
  return { success: true, data: list };
}

function formatSheetDate(dateStr) {
  if (!dateStr) {
    dateStr = new Date().toISOString().split('T')[0];
  }
  // dateStr format is "YYYY-MM-DD"
  var parts = String(dateStr).split('-');
  if (parts.length < 3) {
    try {
      var d = new Date(dateStr);
      if (!isNaN(d.getTime())) {
        dateStr = d.toISOString().split('T')[0];
        parts = dateStr.split('-');
      } else {
        parts = new Date().toISOString().split('T')[0].split('-');
      }
    } catch(e) {
      parts = new Date().toISOString().split('T')[0].split('-');
    }
  }
  var year = parts[0];
  var monthNum = parseInt(parts[1], 10);
  var day = parts[2];
  
  var months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var monthName = months[monthNum - 1] || "Jan";
  
  return day + "_" + monthName + "_" + year;
}

// --- EXPENSES IMPLEMENTATION ---
function addExpense(data) {
  var ss = SpreadsheetApp.openById(CONFIG.EXPENSE_DB_ID);
  var mainSheet = ss.getSheetByName("Expenses");
  var expId = data.expense_id || ("EXP" + Date.now());
  if (data.expense_id && findRowByColumnValue(mainSheet, 0, expId) !== -1) {
    return {
      success: true,
      recovered: true,
      message: "Expense already recorded",
      data: { expense_id: expId }
    };
  }
  var timestamp = new Date().toISOString();
  var amtVal = parseSafeFloat(data.amount);

  var rowData = [
    expId,
    data.date,
    data.reason,
    amtVal,
    data.category,
    data.payment_method,
    data.notes || "",
    timestamp
  ];

  // 1. Append to main log
  mainSheet.appendRow(rowData);

  // Consolidating all expenses to Expenses (Daily_ tab creation removed)

  return { 
    success: true, 
    data: {
      expense_id: expId,
      date: data.date,
      reason: data.reason,
      amount: amtVal,
      category: data.category,
      payment_method: data.payment_method,
      notes: data.notes || "",
      timestamp: timestamp
    }
  };
}

function getExpenses() {
  var ss = SpreadsheetApp.openById(CONFIG.EXPENSE_DB_ID);
  var sheet = ss.getSheetByName("Expenses");
  var values = sheet.getDataRange().getValues();
  var list = [];
  for (var i = values.length - 1; i >= 1; i--) {
    var rawDate = values[i][1];
    var formattedDate = "";
    if (rawDate) {
      if (rawDate instanceof Date) {
        formattedDate = Utilities.formatDate(rawDate, Session.getScriptTimeZone(), "yyyy-MM-dd");
      } else {
        formattedDate = String(rawDate).split('T')[0];
      }
    }
    list.push({
      expense_id: values[i][0],
      date: formattedDate,
      reason: values[i][2],
      amount: parseSafeFloat(values[i][3]),
      category: values[i][4],
      payment_method: values[i][5],
      notes: values[i][6]
    });
  }
  return { success: true, data: list };
}

function deleteExpense(expenseId) {
  var ss = SpreadsheetApp.openById(CONFIG.EXPENSE_DB_ID);
  var sheet = ss.getSheetByName("Expenses");
  var values = sheet.getDataRange().getValues();
  for (var i = 1; i < values.length; i++) {
    if (values[i][0] === expenseId) {
      sheet.deleteRow(i + 1);
      break;
    }
  }
  return { success: true };
}

// --- FINANCIALS & CASHFLOW ---
function getMasterFinancialSummary() {
  // Aggregate revenue from customer sales and expenses from operational expenses + farmer payouts
  var salesSum = 0;
  var colPaidSum = 0;
  var opExpSum = 0;
  var pendingDuesSum = 0;
  
  var today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");

  try {
    var ssCust = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
    var salesSheet = ssCust.getSheetByName("Sales");
    var salesVal = salesSheet.getDataRange().getValues();
    for (var i = 1; i < salesVal.length; i++) {
      var rowDate = salesVal[i][2];
      if (rowDate) {
        if (rowDate instanceof Date) {
          rowDate = Utilities.formatDate(rowDate, Session.getScriptTimeZone(), "yyyy-MM-dd");
        } else {
          rowDate = String(rowDate).split('T')[0];
        }
        if (rowDate === today) {
          salesSum += parseSafeFloat(salesVal[i][3]);
        }
      }
    }
    
    var custSheet = ssCust.getSheetByName("Customers");
    var custVal = custSheet.getDataRange().getValues();
    for (var i = 1; i < custVal.length; i++) {
      pendingDuesSum += parseSafeFloat(custVal[i][5]);
    }
  } catch(e) {}

  try {
    var ssCol = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
    var paySheet = ssCol.getSheetByName("Payments");
    if (paySheet) {
      var payVal = paySheet.getDataRange().getValues();
      for (var i = 1; i < payVal.length; i++) {
        var rowDate = payVal[i][3];
        if (rowDate) {
          if (rowDate instanceof Date) {
            rowDate = Utilities.formatDate(rowDate, Session.getScriptTimeZone(), "yyyy-MM-dd");
          } else {
            rowDate = String(rowDate).split('T')[0];
          }
          if (rowDate === today) {
            colPaidSum += parseSafeFloat(payVal[i][2]);
          }
        }
      }
    }
  } catch(e) {
    logErrorToSheets("Error in getMasterFinancialSummary parsing Payments: " + e.toString());
  }

  try {
    var ssExp = SpreadsheetApp.openById(CONFIG.EXPENSE_DB_ID);
    var expSheet = ssExp.getSheetByName("Expenses");
    var expVal = expSheet.getDataRange().getValues();
    for (var i = 1; i < expVal.length; i++) {
      var rowDate = expVal[i][1];
      if (rowDate) {
        if (rowDate instanceof Date) {
          rowDate = Utilities.formatDate(rowDate, Session.getScriptTimeZone(), "yyyy-MM-dd");
        } else {
          rowDate = String(rowDate).split('T')[0];
        }
        if (rowDate === today) {
          opExpSum += parseSafeFloat(expVal[i][3]);
        }
      }
    }
  } catch(e) {}

  var totalExp = colPaidSum + opExpSum;

  return {
    success: true,
    data: {
      revenueToday: salesSum,
      cashInToday: salesSum, // Assuming same for simplicity
      expensesToday: totalExp,
      farmerPaymentsToday: colPaidSum,
      opExpensesToday: opExpSum,
      pendingDues: pendingDuesSum,
      netProfit: salesSum - totalExp
    }
  };
}

function getCashFlowStatement() {
  var cashFlows = [];
  // Standard aggregated mock cashflow statement loaded from transactional database dates
  var today = new Date().toISOString().split('T')[0];
  cashFlows.push({
    date: today,
    opening_balance: 100000,
    cash_in: 12400,
    cash_out: 8200 + 3200,
    closing_balance: 101000
  });
  return { success: true, data: cashFlows };
}

// --- WHATSAPP UTILITIES ---
function sendWhatsAppReceipt(data) {
  if (!CONFIG.WHATSAPP_TOKEN || !CONFIG.WHATSAPP_PHONE_ID) return;
  
  // Format message text
  var message = "Hello, Milk Collection Receipt: Quantity " + data.quantity + "L, Total ₹" + data.total_amount + ".";
  
  // Call API Cloud
  var url = "https://graph.facebook.com/v16.0/" + CONFIG.WHATSAPP_PHONE_ID + "/messages";
  var options = {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + CONFIG.WHATSAPP_TOKEN,
      "Content-Type": "application/json"
    },
    payload: JSON.stringify({
      messaging_product: "whatsapp",
      to: "91" + data.farmer_mobile, // Assume mobile is passed
      type: "text",
      text: { body: message }
    }),
    muteHttpExceptions: true
  };
  
  UrlFetchApp.fetch(url, options);
}

function logErrorToSheets(msg) {
  if (!CONFIG.MASTER_DB_ID) return;
  try {
    var ss = SpreadsheetApp.openById(CONFIG.MASTER_DB_ID);
    var sheet = ss.getSheetByName("Error_Logs");
    if (sheet) {
      sheet.appendRow([new Date().toISOString(), msg]);
    }
  } catch(e) {}
}

function parseSafeFloat(val) {
  if (val === undefined || val === null) return 0;
  if (typeof val === 'number') return val;
  var cleaned = String(val).replace(/[^0-9.]/g, '');
  var num = parseFloat(cleaned);
  return isNaN(num) ? 0 : num;
}

function batchLoadData() {
  // NOTE: archivePreviousDayData + cleanupAllDailySheets removed from hot path
  // Archiving is handled by the daily midnight trigger (setupDailyArchiveTrigger)

  var farmers = [];
  var collections = [];
  var products = [];
  var customers = [];
  var sales = [];
  var expenses = [];
  var summary = {};
  var cashFlow = [];

  try {
    farmers = getFarmerList().data;
  } catch(e) {
    logErrorToSheets("batchLoadData getFarmerList error: " + e.toString());
  }
  try {
    collections = getCollectionEntries().data;
  } catch(e) {
    logErrorToSheets("batchLoadData getCollectionEntries error: " + e.toString());
  }
  try {
    products = getProductList().data;
  } catch(e) {
    logErrorToSheets("batchLoadData getProductList error: " + e.toString());
  }
  try {
    customers = getCustomerList().data;
  } catch(e) {
    logErrorToSheets("batchLoadData getCustomerList error: " + e.toString());
  }
  try {
    sales = getSalesHistory().data;
  } catch(e) {
    logErrorToSheets("batchLoadData getSalesHistory error: " + e.toString());
  }
  try {
    expenses = getExpenses().data;
  } catch(e) {
    logErrorToSheets("batchLoadData getExpenses error: " + e.toString());
  }
  try {
    summary = getMasterFinancialSummary().data;
  } catch(e) {
    logErrorToSheets("batchLoadData getMasterFinancialSummary error: " + e.toString());
  }
  try {
    cashFlow = getCashFlowStatement().data;
  } catch(e) {
    logErrorToSheets("batchLoadData getCashFlowStatement error: " + e.toString());
  }

  return {
    success: true,
    data: {
      farmers: farmers,
      collections: collections,
      products: products,
      customers: customers,
      sales: sales,
      expenses: expenses,
      summary: summary,
      cashFlow: cashFlow
    }
  };
}

function importBackupData(data) {
  // 1. Farmers & Collections (Collection DB)
  try {
    var ssCol = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
    if (data.farmers && data.farmers.length > 0) {
      var sheet = ssCol.getSheetByName("Farmers");
      if (sheet) {
        var existingIds = sheet.getDataRange().getValues().map(function(r) { return r[0]; });
        data.farmers.forEach(function(f) {
          if (f.farmer_id && existingIds.indexOf(f.farmer_id) === -1) {
            sheet.appendRow([
              f.farmer_id,
              f.name || "",
              f.mobile || "",
              f.address || "",
              f.milk_type || "Cow",
              parseSafeFloat(f.current_due),
              f.created_at || new Date().toISOString()
            ]);
            existingIds.push(f.farmer_id);
          }
        });
      }
    }
    
    if (data.collections && data.collections.length > 0) {
      var sheet = ssCol.getSheetByName("Milk_Collections");
      if (sheet) {
        var existingIds = sheet.getDataRange().getValues().map(function(r) { return r[0]; });
        data.collections.forEach(function(c) {
          if (c.entry_id && existingIds.indexOf(c.entry_id) === -1) {
            var rowData = [
              c.entry_id,
              c.farmer_name || getFarmerNameById(ssCol, c.farmer_id),
              c.farmer_id || "",
              c.date || "",
              c.milk_type || "Cow",
              parseSafeFloat(c.quantity),
              parseSafeFloat(c.fat),
              parseSafeFloat(c.snf) || 8.5,
              parseSafeFloat(c.calculated_rate),
              parseSafeFloat(c.total_amount),
              parseSafeFloat(c.paid_amount),
              parseSafeFloat(c.due_amount),
              c.status || "Pending",
              c.timestamp || new Date().toISOString()
            ];
            sheet.appendRow(rowData);
            existingIds.push(c.entry_id);

            // Daily_ tab creation removed
          }
        });
      }
    }
  } catch(e) {
    logErrorToSheets("importBackupData Collection DB error: " + e.toString());
  }

  // 2. Customers, Products & Sales (Customer DB)
  try {
    var ssCust = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
    if (data.customers && data.customers.length > 0) {
      var sheet = ssCust.getSheetByName("Customers");
      if (sheet) {
        var existingIds = sheet.getDataRange().getValues().map(function(r) { return r[0]; });
        data.customers.forEach(function(cust) {
          if (cust.customer_id && existingIds.indexOf(cust.customer_id) === -1) {
            sheet.appendRow([
              cust.customer_id,
              cust.shop_name || "",
              cust.owner_name || "",
              cust.mobile || "",
              cust.address || "",
              parseSafeFloat(cust.current_due),
              cust.created_at || new Date().toISOString()
            ]);
            existingIds.push(cust.customer_id);
          }
        });
      }
    }
    
    if (data.products && data.products.length > 0) {
      var sheet = ssCust.getSheetByName("Products");
      if (sheet) {
        var existingIds = sheet.getDataRange().getValues().map(function(r) { return r[0]; });
        data.products.forEach(function(p) {
          if (p.product_id && existingIds.indexOf(p.product_id) === -1) {
            sheet.appendRow([
              p.product_id,
              p.product_name || "",
              p.category || "Other",
              parseSafeFloat(p.unit_price),
              p.status || "Active",
              p.updated_at || new Date().toISOString()
            ]);
            existingIds.push(p.product_id);
          }
        });
      }
    }

    if (data.sales && data.sales.length > 0) {
      var sheet = ssCust.getSheetByName("Sales");
      if (sheet) {
        var existingIds = sheet.getDataRange().getValues().map(function(r) { return r[0]; });
        data.sales.forEach(function(s) {
          if (s.bill_id && existingIds.indexOf(s.bill_id) === -1) {
            var custName = s.customer_name || getCustomerNameById(ssCust, s.customer_id);
            var rowData = [
              s.bill_id,
              s.customer_id || "",
              custName,
              s.date || "",
              parseSafeFloat(s.total_amount),
              parseSafeFloat(s.paid_amount),
              parseSafeFloat(s.due_amount),
              s.status || "Pending",
              s.timestamp || new Date().toISOString()
            ];
            sheet.appendRow(rowData);
            existingIds.push(s.bill_id);

            // Daily_ tab creation removed
          }
        });
      }
    }
  } catch(e) {
    logErrorToSheets("importBackupData Customer DB error: " + e.toString());
  }

  // 3. Expenses (Expense DB)
  try {
    var ssExp = SpreadsheetApp.openById(CONFIG.EXPENSE_DB_ID);
    if (data.expenses && data.expenses.length > 0) {
      var sheet = ssExp.getSheetByName("Expenses");
      if (sheet) {
        var existingIds = sheet.getDataRange().getValues().map(function(r) { return r[0]; });
        data.expenses.forEach(function(exp) {
          if (exp.expense_id && existingIds.indexOf(exp.expense_id) === -1) {
            var rowData = [
              exp.expense_id,
              exp.date || "",
              exp.reason || "",
              parseSafeFloat(exp.amount),
              exp.category || "Other",
              exp.payment_method || "Cash",
              exp.notes || "",
              exp.timestamp || new Date().toISOString()
            ];
            sheet.appendRow(rowData);
            existingIds.push(exp.expense_id);

            // Daily_ tab creation removed
          }
        });
      }
    }
  } catch(e) {
    logErrorToSheets("importBackupData Expense DB error: " + e.toString());
  }

  return { success: true, message: "Backup data synchronized successfully" };
}

function getSpreadsheetTabUrl(requestData) {
  var type = requestData.type; // 'collection', 'customer', 'expense'
  
  var spreadsheetId = "";
  var tabName = "";
  
  if (type === 'collection') {
    spreadsheetId = CONFIG.COLLECTION_DB_ID;
    tabName = "Milk_Collections";
  } else if (type === 'customer') {
    spreadsheetId = CONFIG.CUSTOMER_DB_ID;
    tabName = "Sales";
  } else if (type === 'expense') {
    spreadsheetId = CONFIG.EXPENSE_DB_ID;
    tabName = "Expenses";
  } else {
    throw new Error("Invalid spreadsheet type: " + type);
  }
  
  if (!spreadsheetId) {
    throw new Error("Spreadsheet ID for " + type + " is not configured.");
  }
  
  var ss = SpreadsheetApp.openById(spreadsheetId);
  var sheet = ss.getSheetByName(tabName);
  if (!sheet) {
    throw new Error("Sheet tab " + tabName + " not found.");
  }
  
  var sheetId = sheet.getSheetId();
  var url = "https://docs.google.com/spreadsheets/d/" + spreadsheetId + "/edit#gid=" + sheetId;
  
  return { success: true, url: url };
}

function deleteFarmer(requestData) {
  var farmerId = requestData.farmer_id || requestData.farmerId;
  if (!farmerId) {
    throw new Error("Farmer ID is required for deletion");
  }
  var ss = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
  var sheet = ss.getSheetByName("Farmers");
  var values = sheet.getDataRange().getValues();
  for (var i = 1; i < values.length; i++) {
    if (String(values[i][0]).trim() === String(farmerId).trim()) {
      sheet.deleteRow(i + 1);
      break;
    }
  }
  return { success: true, message: "Farmer deleted successfully" };
}

function clearTransactions(requestData) {
  var clearMaster = requestData && (requestData.clearMaster === true || requestData.clearMaster === "true");

  // 1. Collection DB
  try {
    var ssCol = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
    clearSheetKeepHeader(ssCol, "Milk_Collections");
    clearSheetKeepHeader(ssCol, "Payments");
    if (clearMaster) {
      clearSheetKeepHeader(ssCol, "Farmers");
    } else {
      resetDues(ssCol, "Farmers", 5); // 0-indexed column 5 is current_due (6th column)
    }
    deleteDailySheets(ssCol);
  } catch(e) {
    logErrorToSheets("clearTransactions Collection DB error: " + e.toString());
  }

  // 2. Customer DB
  try {
    var ssCust = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
    clearSheetKeepHeader(ssCust, "Sales");
    clearSheetKeepHeader(ssCust, "Payments");
    if (clearMaster) {
      clearSheetKeepHeader(ssCust, "Customers");
      clearSheetKeepHeader(ssCust, "Products");
      // Re-seed default products
      var prodSheet = ssCust.getSheetByName("Products");
      if (prodSheet) {
        var defaultProds = [
          ["P001", "Milk Packet 500ml", "Milk", 30, "Active", new Date().toISOString()],
          ["P002", "Milk Packet 1L", "Milk", 62, "Active", new Date().toISOString()],
          ["P003", "Curd Cup 200g", "Curd", 25, "Active", new Date().toISOString()],
          ["P004", "Curd Packet 500g", "Curd", 55, "Active", new Date().toISOString()],
          ["P005", "Paneer 200g", "Paneer", 85, "Active", new Date().toISOString()],
          ["P006", "Butter 100g", "Butter", 55, "Active", new Date().toISOString()],
          ["P007", "Ghee 1L", "Ghee", 650, "Active", new Date().toISOString()]
        ];
        for (var k = 0; k < defaultProds.length; k++) {
          prodSheet.appendRow(defaultProds[k]);
        }
      }
    } else {
      resetDues(ssCust, "Customers", 5); // 0-indexed column 5 is current_due
    }
    deleteDailySheets(ssCust);
  } catch(e) {
    logErrorToSheets("clearTransactions Customer DB error: " + e.toString());
  }

  // 3. Expense DB
  try {
    var ssExp = SpreadsheetApp.openById(CONFIG.EXPENSE_DB_ID);
    clearSheetKeepHeader(ssExp, "Expenses");
    deleteDailySheets(ssExp);
  } catch(e) {
    logErrorToSheets("clearTransactions Expense DB error: " + e.toString());
  }

  return { success: true, message: "All transactions and databases cleared successfully" };
}

function clearSheetKeepHeader(ss, sheetName) {
  var sheet = ss.getSheetByName(sheetName);
  if (sheet) {
    var lastRow = sheet.getLastRow();
    if (lastRow > 1) {
      sheet.deleteRows(2, lastRow - 1);
    }
  }
}

function resetDues(ss, sheetName, dueColIndex) {
  var sheet = ss.getSheetByName(sheetName);
  if (sheet) {
    var lastRow = sheet.getLastRow();
    if (lastRow > 1) {
      var range = sheet.getRange(2, dueColIndex + 1, lastRow - 1, 1);
      var values = [];
      for (var i = 0; i < lastRow - 1; i++) {
        values.push([0]);
      }
      range.setValues(values);
    }
  }
}

function deleteDailySheets(ss) {
  var sheets = ss.getSheets();
  sheets.forEach(function(sheet) {
    var name = sheet.getName();
    if (name.indexOf("Daily_") === 0) {
      ss.deleteSheet(sheet);
    }
  });
}

// =============================================================================
// --- DAILY COLLECTION SPREADSHEET SYSTEM ---
// Automatically creates one Google Spreadsheet per day for milk collections.
// Naming: Gaudai_Collection_YYYY-MM-DD
// Drive: Gaudai Dairy ERP Collections / Year / Month /
// Mapping: PropertiesService (fast cache) + Master DB Settings sheet
// =============================================================================

/** In-memory cache for daily spreadsheet mappings (survives within a single execution) */
var _dailySheetsCache = null;

/**
 * Load the daily spreadsheet mapping from PropertiesService.
 * Uses year-based partitioning: DAILY_SHEETS_MAP_YYYY
 */
function loadDailySheetsMap(yearStr) {
  if (!yearStr) {
    var now = new Date();
    yearStr = Utilities.formatDate(now, Session.getScriptTimeZone(), "yyyy");
  }
  var key = "DAILY_SHEETS_MAP_" + yearStr;
  try {
    var raw = PropertiesService.getScriptProperties().getProperty(key);
    if (raw) return JSON.parse(raw);
  } catch(e) {}
  return {};
}

/**
 * Save the daily spreadsheet mapping to PropertiesService.
 */
function saveDailySheetsMap(yearStr, map) {
  var key = "DAILY_SHEETS_MAP_" + yearStr;
  try {
    PropertiesService.getScriptProperties().setProperty(key, JSON.stringify(map));
  } catch(e) {
    logErrorToSheets("saveDailySheetsMap error: " + e.toString());
  }
}

/**
 * Get or create the root Drive folder "Gaudai Dairy ERP Collections".
 * Returns the folder object.
 */
function getOrCreateRootFolder() {
  var rootName = "Gaudai Dairy ERP Collections";
  var folders = DriveApp.getFoldersByName(rootName);
  if (folders.hasNext()) return folders.next();
  return DriveApp.createFolder(rootName);
}

/**
 * Get or create the Year/Month subfolder hierarchy.
 * Returns the month folder object.
 */
function getOrCreateDriveFolder(yearStr, monthStr) {
  var rootFolder = getOrCreateRootFolder();

  // Year folder
  var yearFolders = rootFolder.getFoldersByName(yearStr);
  var yearFolder = yearFolders.hasNext() ? yearFolders.next() : rootFolder.createFolder(yearStr);

  // Month folder
  var monthFolders = yearFolder.getFoldersByName(monthStr);
  var monthFolder = monthFolders.hasNext() ? monthFolders.next() : yearFolder.createFolder(monthStr);

  return monthFolder;
}

/**
 * Get the month name from a date string (YYYY-MM-DD).
 */
function getMonthName(dateStr) {
  var months = ["January", "February", "March", "April", "May", "June",
                "July", "August", "September", "October", "November", "December"];
  var parts = dateStr.split('-');
  var monthIndex = parseInt(parts[1], 10) - 1;
  return months[monthIndex] || "January";
}

/**
 * Setup a new daily spreadsheet with headers and formatting.
 */
function setupDailyCollectionSheet(ss) {
  var headers = ["entry_id", "farmer_name", "farmer_id", "date", "milk_type",
                 "quantity", "fat", "snf", "calculated_rate", "total_amount",
                 "paid_amount", "due_amount", "status", "time"];

  // Rename the default sheet or create Milk_Collections
  var sheet = ss.getSheetByName("Sheet1");
  if (sheet) {
    sheet.setName("Milk_Collections");
  } else {
    sheet = ss.getSheetByName("Milk_Collections");
    if (!sheet) {
      sheet = ss.insertSheet("Milk_Collections");
    }
  }

  // Set headers
  var headerRange = sheet.getRange(1, 1, 1, headers.length);
  headerRange.setValues([headers]);
  headerRange.setFontWeight("bold");
  headerRange.setBackground("#e8f5e9");
  headerRange.setFontFamily("Roboto");
  headerRange.setFontSize(10);

  // Freeze header row
  sheet.setFrozenRows(1);

  // Auto-resize columns
  for (var c = 1; c <= headers.length; c++) {
    try { sheet.autoResizeColumn(c); } catch(ex) {}
  }

  return sheet;
}

/**
 * Core: Get or create a daily spreadsheet for a given date.
 * Returns { spreadsheetId, spreadsheetName, folderId, isNew }
 */
function getOrCreateDailySpreadsheet(dateStr) {
  if (!dateStr) {
    dateStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
  }

  var parts = dateStr.split('-');
  var yearStr = parts[0];
  var monthStr = getMonthName(dateStr);
  var ssName = "Gaudai_Collection_" + dateStr;

  // 1. Check PropertiesService cache
  var map = loadDailySheetsMap(yearStr);
  if (map[dateStr] && map[dateStr].id) {
    // Verify the spreadsheet still exists
    try {
      SpreadsheetApp.openById(map[dateStr].id);
      return {
        spreadsheetId: map[dateStr].id,
        spreadsheetName: ssName,
        folderId: map[dateStr].folderId || "",
        isNew: false
      };
    } catch(e) {
      // Spreadsheet was deleted — fall through to create new one
      Logger.log("Daily spreadsheet " + dateStr + " was deleted, recreating...");
    }
  }

  // 2. Create new spreadsheet
  var newSS = SpreadsheetApp.create(ssName);
  var spreadsheetId = newSS.getId();

  // 3. Setup sheet structure
  setupDailyCollectionSheet(newSS);

  // 4. Move to correct Drive folder
  var monthFolder = getOrCreateDriveFolder(yearStr, monthStr);
  var file = DriveApp.getFileById(spreadsheetId);
  monthFolder.addFile(file);
  // Remove from root "My Drive"
  var parents = file.getParents();
  while (parents.hasNext()) {
    var parent = parents.next();
    if (parent.getId() !== monthFolder.getId()) {
      parent.removeFile(file);
    }
  }
  var folderId = monthFolder.getId();

  // 5. Register in mapping
  map[dateStr] = {
    id: spreadsheetId,
    folderId: folderId,
    name: ssName,
    count: 0,
    createdAt: new Date().toISOString(),
    lastSyncAt: new Date().toISOString(),
    status: "active"
  };
  saveDailySheetsMap(yearStr, map);

  Logger.log("✅ Created daily spreadsheet: " + ssName + " (" + spreadsheetId + ")");

  return {
    spreadsheetId: spreadsheetId,
    spreadsheetName: ssName,
    folderId: folderId,
    isNew: true
  };
}

/**
 * Sync a collection entry to its daily spreadsheet (upsert).
 * Prevents duplicate rows by checking entry_id.
 */
function syncCollectionToDaily(entryData) {
  var dateStr = entryData.date;
  if (!dateStr) return;
  if (dateStr instanceof Date) {
    dateStr = Utilities.formatDate(dateStr, Session.getScriptTimeZone(), "yyyy-MM-dd");
  } else {
    dateStr = String(dateStr).split('T')[0];
  }

  var daily = getOrCreateDailySpreadsheet(dateStr);
  var ss = SpreadsheetApp.openById(daily.spreadsheetId);
  var sheet = ss.getSheetByName("Milk_Collections");
  if (!sheet) {
    sheet = setupDailyCollectionSheet(ss);
  }

  var entryId = String(entryData.entry_id || "");

  // Check for existing row (prevent duplicates)
  var lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    var colA = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < colA.length; i++) {
      if (String(colA[i][0]) === entryId) {
        // Update existing row
        var rowNum = i + 2;
        var rowData = [
          entryData.entry_id, entryData.farmer_name, entryData.farmer_id,
          entryData.date, entryData.milk_type, entryData.quantity,
          entryData.fat, entryData.snf, entryData.calculated_rate,
          entryData.total_amount, entryData.paid_amount, entryData.due_amount,
          entryData.status, entryData.time
        ];
        sheet.getRange(rowNum, 1, 1, 14).setValues([rowData]);
        Logger.log("Updated row " + rowNum + " in " + daily.spreadsheetName + " for entry " + entryId);
        return;
      }
    }
  }

  // Append new row
  var newRow = [
    entryData.entry_id, entryData.farmer_name, entryData.farmer_id,
    entryData.date, entryData.milk_type, entryData.quantity,
    entryData.fat, entryData.snf, entryData.calculated_rate,
    entryData.total_amount, entryData.paid_amount, entryData.due_amount,
    entryData.status, entryData.time
  ];
  sheet.appendRow(newRow);

  // Update record count in mapping
  var yearStr = dateStr.split('-')[0];
  var map = loadDailySheetsMap(yearStr);
  if (map[dateStr]) {
    map[dateStr].count = sheet.getLastRow() - 1;
    map[dateStr].lastSyncAt = new Date().toISOString();
    saveDailySheetsMap(yearStr, map);
  }

  Logger.log("Appended entry " + entryId + " to " + daily.spreadsheetName);
}

/**
 * Update specific columns of a row in a daily spreadsheet.
 * Used for payment status changes.
 */
function updateDailySpreadsheetRow(entryId, dateStr, updates) {
  if (!dateStr || !entryId) return;
  dateStr = String(dateStr).split('T')[0];

  var yearStr = dateStr.split('-')[0];
  var map = loadDailySheetsMap(yearStr);
  if (!map[dateStr] || !map[dateStr].id) return; // No daily sheet for this date

  try {
    var ss = SpreadsheetApp.openById(map[dateStr].id);
    var sheet = ss.getSheetByName("Milk_Collections");
    if (!sheet) return;

    var lastRow = sheet.getLastRow();
    if (lastRow <= 1) return;

    // Column indices (1-based): paid_amount=11, due_amount=12, status=13
    var colA = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < colA.length; i++) {
      if (String(colA[i][0]) === entryId) {
        var rowNum = i + 2;
        if (updates.paid_amount !== undefined) sheet.getRange(rowNum, 11).setValue(updates.paid_amount);
        if (updates.due_amount !== undefined) sheet.getRange(rowNum, 12).setValue(updates.due_amount);
        if (updates.status !== undefined) sheet.getRange(rowNum, 13).setValue(updates.status);
        
        // Update lastSyncAt
        map[dateStr].lastSyncAt = new Date().toISOString();
        saveDailySheetsMap(yearStr, map);
        
        Logger.log("Updated daily row for entry " + entryId + " in " + dateStr);
        return;
      }
    }
  } catch(e) {
    logErrorToSheets("updateDailySpreadsheetRow error: " + e.toString());
  }
}

/**
 * Delete a collection entry from its daily spreadsheet.
 */
function deleteCollectionFromDaily(entryId, dateStr) {
  if (!dateStr || !entryId) return;
  dateStr = String(dateStr).split('T')[0];
  var yearStr = dateStr.split('-')[0];
  var map = loadDailySheetsMap(yearStr);
  if (!map[dateStr] || !map[dateStr].id) return;

  try {
    var ss = SpreadsheetApp.openById(map[dateStr].id);
    var sheet = ss.getSheetByName("Milk_Collections");
    if (!sheet) return;
    var lastRow = sheet.getLastRow();
    if (lastRow <= 1) return;
    var colA = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < colA.length; i++) {
      if (String(colA[i][0]) === entryId) {
        sheet.deleteRow(i + 2);
        map[dateStr].count = Math.max(0, (map[dateStr].count || 1) - 1);
        map[dateStr].lastSyncAt = new Date().toISOString();
        saveDailySheetsMap(yearStr, map);
        Logger.log("Deleted entry " + entryId + " from daily " + dateStr);
        return;
      }
    }
  } catch(e) {
    logErrorToSheets("deleteCollectionFromDaily error: " + e.toString());
  }
}

/**
 * Proactively create today's daily spreadsheet if it doesn't exist.
 * Called by midnight trigger to ensure spreadsheet is ready before first entry.
 */
function prepareDailySpreadsheet() {
  loadConfigFromProperties();
  var today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
  var result = getOrCreateDailySpreadsheet(today);
  return {
    success: true,
    message: result.isNew
      ? "Created daily spreadsheet for " + today + ": " + result.spreadsheetName
      : "Daily spreadsheet for " + today + " already exists.",
    data: result
  };
}

/**
 * Get info about a specific date's spreadsheet.
 */
function getDailySpreadsheetInfo(requestData) {
  var dateStr = requestData.date;
  if (!dateStr) {
    dateStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd");
  }
  var yearStr = dateStr.split('-')[0];
  var map = loadDailySheetsMap(yearStr);
  var entry = map[dateStr];

  if (!entry || !entry.id) {
    return { success: true, data: null, message: "No spreadsheet found for " + dateStr };
  }

  // Build Drive URL
  var url = "https://docs.google.com/spreadsheets/d/" + entry.id + "/edit";

  return {
    success: true,
    data: {
      date: dateStr,
      spreadsheetId: entry.id,
      spreadsheetName: entry.name || ("Gaudai_Collection_" + dateStr),
      folderId: entry.folderId || "",
      recordCount: entry.count || 0,
      createdAt: entry.createdAt || "",
      lastSyncAt: entry.lastSyncAt || "",
      status: entry.status || "active",
      url: url,
      year: yearStr,
      month: getMonthName(dateStr)
    }
  };
}

/**
 * Admin endpoint: Get list of all daily spreadsheets.
 * Supports optional year filter.
 */
function getDailySpreadsheetAdmin(requestData) {
  var targetYear = requestData && requestData.year;
  var years = [];

  if (targetYear) {
    years = [String(targetYear)];
  } else {
    // Scan for all year maps
    var props = PropertiesService.getScriptProperties().getProperties();
    for (var key in props) {
      if (key.indexOf("DAILY_SHEETS_MAP_") === 0) {
        years.push(key.replace("DAILY_SHEETS_MAP_", ""));
      }
    }
    years.sort();
  }

  var allSheets = [];
  for (var y = 0; y < years.length; y++) {
    var map = loadDailySheetsMap(years[y]);
    var dates = Object.keys(map).sort();
    for (var d = 0; d < dates.length; d++) {
      var entry = map[dates[d]];
      allSheets.push({
        date: dates[d],
        spreadsheetId: entry.id,
        spreadsheetName: entry.name || ("Gaudai_Collection_" + dates[d]),
        folderId: entry.folderId || "",
        recordCount: entry.count || 0,
        createdAt: entry.createdAt || "",
        lastSyncAt: entry.lastSyncAt || "",
        status: entry.status || "active",
        url: "https://docs.google.com/spreadsheets/d/" + entry.id + "/edit",
        year: dates[d].split('-')[0],
        month: getMonthName(dates[d])
      });
    }
  }

  return {
    success: true,
    data: allSheets,
    totalCount: allSheets.length
  };
}

/**
 * Re-sync a specific date's daily spreadsheet from the master Milk_Collections.
 * Rebuilds the daily sheet completely from master data.
 */
function resyncDailySpreadsheet(requestData) {
  loadConfigFromProperties();
  var dateStr = requestData.date;
  if (!dateStr) return { success: false, message: "date parameter required" };
  dateStr = String(dateStr).split('T')[0];

  if (!CONFIG.COLLECTION_DB_ID) return { success: false, message: "COLLECTION_DB_ID not configured" };

  // Read all entries for this date from master
  var tz = Session.getScriptTimeZone();
  var ssCol = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
  var colSheet = ssCol.getSheetByName("Milk_Collections");
  if (!colSheet || colSheet.getLastRow() <= 1) {
    return { success: true, message: "No collection data found.", data: { recordCount: 0 } };
  }

  var allData = colSheet.getDataRange().getValues();
  var headers = allData[0];
  var filteredRows = [];
  for (var i = 1; i < allData.length; i++) {
    var cell = allData[i][3]; // date column
    var cellDate = (cell instanceof Date)
      ? Utilities.formatDate(cell, tz, "yyyy-MM-dd")
      : String(cell || "").split('T')[0];
    if (cellDate === dateStr) {
      filteredRows.push(allData[i]);
    }
  }

  if (filteredRows.length === 0) {
    return { success: true, message: "No records found for " + dateStr, data: { recordCount: 0 } };
  }

  // Get or create the daily spreadsheet
  var daily = getOrCreateDailySpreadsheet(dateStr);
  var ss = SpreadsheetApp.openById(daily.spreadsheetId);
  var sheet = ss.getSheetByName("Milk_Collections");
  if (!sheet) sheet = setupDailyCollectionSheet(ss);

  // Clear existing data (keep header)
  var lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    sheet.deleteRows(2, lastRow - 1);
  }

  // Write all filtered rows
  if (filteredRows.length > 0) {
    sheet.getRange(2, 1, filteredRows.length, filteredRows[0].length).setValues(filteredRows);
  }

  // Update mapping
  var yearStr = dateStr.split('-')[0];
  var map = loadDailySheetsMap(yearStr);
  if (map[dateStr]) {
    map[dateStr].count = filteredRows.length;
    map[dateStr].lastSyncAt = new Date().toISOString();
    map[dateStr].status = "active";
    saveDailySheetsMap(yearStr, map);
  }

  return {
    success: true,
    message: "Re-synced " + filteredRows.length + " records for " + dateStr,
    data: {
      date: dateStr,
      recordCount: filteredRows.length,
      spreadsheetId: daily.spreadsheetId,
      spreadsheetName: daily.spreadsheetName
    }
  };
}

/**
 * Verify consistency between master sheet and daily spreadsheet for a date.
 */
function verifyDailySpreadsheet(requestData) {
  loadConfigFromProperties();
  var dateStr = requestData.date;
  if (!dateStr) return { success: false, message: "date parameter required" };
  dateStr = String(dateStr).split('T')[0];

  if (!CONFIG.COLLECTION_DB_ID) return { success: false, message: "Not configured" };

  var tz = Session.getScriptTimeZone();

  // Count in master
  var ssCol = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
  var colSheet = ssCol.getSheetByName("Milk_Collections");
  var masterCount = 0;
  if (colSheet && colSheet.getLastRow() > 1) {
    var allData = colSheet.getDataRange().getValues();
    for (var i = 1; i < allData.length; i++) {
      var cell = allData[i][3];
      var cellDate = (cell instanceof Date)
        ? Utilities.formatDate(cell, tz, "yyyy-MM-dd")
        : String(cell || "").split('T')[0];
      if (cellDate === dateStr) masterCount++;
    }
  }

  // Count in daily
  var dailyCount = 0;
  var yearStr = dateStr.split('-')[0];
  var map = loadDailySheetsMap(yearStr);
  if (map[dateStr] && map[dateStr].id) {
    try {
      var ssd = SpreadsheetApp.openById(map[dateStr].id);
      var sh = ssd.getSheetByName("Milk_Collections");
      if (sh) dailyCount = Math.max(0, sh.getLastRow() - 1);
    } catch(e) {}
  }

  var isConsistent = masterCount === dailyCount;

  return {
    success: true,
    data: {
      date: dateStr,
      masterCount: masterCount,
      dailyCount: dailyCount,
      isConsistent: isConsistent,
      hasDailySheet: !!(map[dateStr] && map[dateStr].id),
      message: isConsistent ? "Consistent" : "MISMATCH: Master=" + masterCount + ", Daily=" + dailyCount
    }
  };
}

/**
 * Migrate historical data from master Milk_Collections to daily spreadsheets.
 * Processes in batches to stay within Apps Script time limits.
 * Safe to run multiple times (idempotent).
 */
function migrateToDailySpreadsheets(requestData) {
  loadConfigFromProperties();
  if (!CONFIG.COLLECTION_DB_ID) return { success: false, message: "COLLECTION_DB_ID not configured" };

  var batchSize = (requestData && requestData.batchSize) ? parseInt(requestData.batchSize) : 20;
  var skipExisting = (requestData && requestData.skipExisting !== false);
  var tz = Session.getScriptTimeZone();

  // Read all collection entries
  var ssCol = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
  var colSheet = ssCol.getSheetByName("Milk_Collections");
  if (!colSheet || colSheet.getLastRow() <= 1) {
    return { success: true, message: "No collection data to migrate.", data: { totalRecords: 0, datesProcessed: 0 } };
  }

  var allData = colSheet.getDataRange().getValues();
  var headers = allData[0];

  // Group rows by date
  var dateGroups = {};
  for (var i = 1; i < allData.length; i++) {
    var cell = allData[i][3];
    var dateKey = (cell instanceof Date)
      ? Utilities.formatDate(cell, tz, "yyyy-MM-dd")
      : String(cell || "").split('T')[0];
    if (!dateKey || dateKey === "undefined" || dateKey === "") continue;
    if (!dateGroups[dateKey]) dateGroups[dateKey] = [];
    dateGroups[dateKey].push(allData[i]);
  }

  var allDates = Object.keys(dateGroups).sort();
  var report = {
    totalRecords: allData.length - 1,
    totalDates: allDates.length,
    datesProcessed: 0,
    datesSkipped: 0,
    datesCreated: 0,
    errors: [],
    details: []
  };

  // Process in batches
  var processed = 0;
  for (var d = 0; d < allDates.length && processed < batchSize; d++) {
    var dateStr = allDates[d];
    var rows = dateGroups[dateStr];
    var yearStr = dateStr.split('-')[0];
    var map = loadDailySheetsMap(yearStr);

    // Skip if already exists and skipExisting is true
    if (skipExisting && map[dateStr] && map[dateStr].id) {
      try {
        SpreadsheetApp.openById(map[dateStr].id); // verify it exists
        report.datesSkipped++;
        report.details.push({ date: dateStr, action: "skipped", records: rows.length, reason: "already exists" });
        continue;
      } catch(e) {
        // Spreadsheet deleted, proceed to recreate
      }
    }

    try {
      var daily = getOrCreateDailySpreadsheet(dateStr);
      var ss = SpreadsheetApp.openById(daily.spreadsheetId);
      var sheet = ss.getSheetByName("Milk_Collections");
      if (!sheet) sheet = setupDailyCollectionSheet(ss);

      // Clear existing data and rewrite
      var lastRow = sheet.getLastRow();
      if (lastRow > 1) {
        sheet.deleteRows(2, lastRow - 1);
      }

      if (rows.length > 0) {
        sheet.getRange(2, 1, rows.length, rows[0].length).setValues(rows);
      }

      // Update mapping count
      map = loadDailySheetsMap(yearStr);
      if (map[dateStr]) {
        map[dateStr].count = rows.length;
        map[dateStr].lastSyncAt = new Date().toISOString();
        saveDailySheetsMap(yearStr, map);
      }

      report.datesCreated++;
      report.details.push({ date: dateStr, action: "migrated", records: rows.length, spreadsheetId: daily.spreadsheetId });
      processed++;
    } catch(e) {
      report.errors.push({ date: dateStr, error: e.toString() });
      report.details.push({ date: dateStr, action: "error", records: rows.length, error: e.toString() });
      processed++;
    }
  }

  report.datesProcessed = processed;
  var hasMore = (report.datesSkipped + processed) < allDates.length;

  return {
    success: true,
    message: "Migration batch complete. Processed " + processed + " dates, skipped " + report.datesSkipped +
             ", errors: " + report.errors.length + (hasMore ? ". More dates remaining — run again." : ". All dates processed."),
    data: report,
    hasMore: hasMore
  };
}

// =============================================================================
// --- DAILY ARCHIVING SYSTEM ---
// Creates separate Google Drive spreadsheets for each day's data:
//   "DD-MM-YY Collection", "DD-MM-YY Sales", "DD-MM-YY Expenses"
// Auto-triggered at midnight IST. Also checked on every batchLoadData call.
// =============================================================================

/**
 * Archives yesterday's data into separate named Google Spreadsheets.
 * Skips silently if already archived. Safe to call repeatedly.
 */
function archivePreviousDayData() {
  loadConfigFromProperties();
  if (!CONFIG.COLLECTION_DB_ID && !CONFIG.CUSTOMER_DB_ID && !CONFIG.EXPENSE_DB_ID) return { success: false, message: "Not configured" };

  var tz = Session.getScriptTimeZone();
  var yesterday = new Date(new Date().getTime() - 24 * 60 * 60 * 1000);
  var yesterdayStr = Utilities.formatDate(yesterday, tz, "yyyy-MM-dd");

  // Fast check: already archived?
  var props = PropertiesService.getScriptProperties();
  var archivedDates = [];
  try { archivedDates = JSON.parse(props.getProperty("ARCHIVED_DATES") || "[]"); } catch(e) { archivedDates = []; }
  if (archivedDates.indexOf(yesterdayStr) !== -1) {
    return { success: true, message: "Already archived for " + yesterdayStr, alreadyDone: true };
  }

  var parts = yesterdayStr.split('-'); // [yyyy, mm, dd]
  var archiveName = parts[2] + '-' + parts[1] + '-' + parts[0].slice(2); // DD-MM-YY
  return _runArchiveForDate(yesterdayStr, archiveName, archivedDates, props);
}

/**
 * Archives data for a specific date (for manual/backfill use via API).
 * requestData.date = "yyyy-MM-dd"
 */
function archiveSpecificDate(requestData) {
  loadConfigFromProperties();
  var dateStr = requestData.date;
  if (!dateStr) return { success: false, message: "date parameter required (yyyy-MM-dd)" };

  var parts = dateStr.split('-');
  var archiveName = parts[2] + '-' + parts[1] + '-' + parts[0].slice(2); // DD-MM-YY

  var props = PropertiesService.getScriptProperties();
  var archivedDates = [];
  try { archivedDates = JSON.parse(props.getProperty("ARCHIVED_DATES") || "[]"); } catch(e) { archivedDates = []; }

  // Allow forced re-archive: remove from done list if present
  var idx = archivedDates.indexOf(dateStr);
  if (idx !== -1 && !requestData.force) {
    return { success: true, message: "Already archived for " + dateStr + ". Use force:true to re-archive.", alreadyDone: true };
  }
  if (idx !== -1) archivedDates.splice(idx, 1);

  return _runArchiveForDate(dateStr, archiveName, archivedDates, props);
}

/** Internal: performs the actual archive for a given date string */
function _runArchiveForDate(dateStr, archiveName, archivedDates, props) {
  var tz = Session.getScriptTimeZone();
  var archivedAny = false;
  var results = [];

  // Helper: filter rows by date column index
  function filterRowsByDate(allData, dateColIndex) {
    var out = [];
    for (var i = 1; i < allData.length; i++) {
      var cell = allData[i][dateColIndex];
      var cellDate = (cell instanceof Date) ? Utilities.formatDate(cell, tz, "yyyy-MM-dd") : String(cell || "").split('T')[0];
      if (cellDate === dateStr) out.push(allData[i]);
    }
    return out;
  }

  // Helper: write rows to a new spreadsheet
  function writeArchiveSheet(ssName, sheetTabName, headers, rows) {
    var newSS = SpreadsheetApp.create(ssName);
    var sh = newSS.getActiveSheet();
    sh.setName(sheetTabName);
    // Write header with bold formatting
    var headerRange = sh.getRange(1, 1, 1, headers.length);
    headerRange.setValues([headers]);
    headerRange.setFontWeight("bold");
    headerRange.setBackground("#e8f5e9");
    // Write data rows
    for (var r = 0; r < rows.length; r++) {
      sh.appendRow(rows[r]);
    }
    // Auto-resize columns
    for (var c = 1; c <= headers.length; c++) {
      try { sh.autoResizeColumn(c); } catch(ex) {}
    }
    return newSS;
  }

  // 1. Archive Milk Collections
  if (CONFIG.COLLECTION_DB_ID) {
    try {
      var ssCol = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
      var colSheet = ssCol.getSheetByName("Milk_Collections");
      if (colSheet && colSheet.getLastRow() > 1) {
        var colData = colSheet.getDataRange().getValues();
        var filteredRows = filterRowsByDate(colData, 3); // date in column D (index 3)
        if (filteredRows.length > 0) {
          var newSS = writeArchiveSheet(archiveName + " Collection", "Collection", colData[0], filteredRows);
          results.push({ type: "Collection", url: newSS.getUrl(), rows: filteredRows.length, name: archiveName + " Collection" });
          archivedAny = true;
          Logger.log("✅ Collection archive created: " + newSS.getUrl());
        } else {
          Logger.log("No Collection data for " + dateStr);
        }
      }
    } catch(e) {
      logErrorToSheets("_runArchiveForDate Collection error (" + dateStr + "): " + e.toString());
    }
  }

  // 2. Archive Sales
  if (CONFIG.CUSTOMER_DB_ID) {
    try {
      var ssCust = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
      var salesSheet = ssCust.getSheetByName("Sales");
      if (salesSheet && salesSheet.getLastRow() > 1) {
        var salesData = salesSheet.getDataRange().getValues();
        var filteredRows = filterRowsByDate(salesData, 3); // date in column D (index 3)
        if (filteredRows.length > 0) {
          var newSS = writeArchiveSheet(archiveName + " Sales", "Sales", salesData[0], filteredRows);
          results.push({ type: "Sales", url: newSS.getUrl(), rows: filteredRows.length, name: archiveName + " Sales" });
          archivedAny = true;
          Logger.log("✅ Sales archive created: " + newSS.getUrl());
        } else {
          Logger.log("No Sales data for " + dateStr);
        }
      }
    } catch(e) {
      logErrorToSheets("_runArchiveForDate Sales error (" + dateStr + "): " + e.toString());
    }
  }

  // 3. Archive Expenses
  if (CONFIG.EXPENSE_DB_ID) {
    try {
      var ssExp = SpreadsheetApp.openById(CONFIG.EXPENSE_DB_ID);
      var expSheet = ssExp.getSheetByName("Expenses");
      if (expSheet && expSheet.getLastRow() > 1) {
        var expData = expSheet.getDataRange().getValues();
        var filteredRows = filterRowsByDate(expData, 1); // date in column B (index 1) for Expenses
        if (filteredRows.length > 0) {
          var newSS = writeArchiveSheet(archiveName + " Expenses", "Expenses", expData[0], filteredRows);
          results.push({ type: "Expenses", url: newSS.getUrl(), rows: filteredRows.length, name: archiveName + " Expenses" });
          archivedAny = true;
          Logger.log("✅ Expenses archive created: " + newSS.getUrl());
        } else {
          Logger.log("No Expenses data for " + dateStr);
        }
      }
    } catch(e) {
      logErrorToSheets("_runArchiveForDate Expenses error (" + dateStr + "): " + e.toString());
    }
  }

  if (archivedAny) {
    archivedDates.push(dateStr);
    props.setProperty("ARCHIVED_DATES", JSON.stringify(archivedDates));
    Logger.log("Archive completed for date: " + dateStr);
  }

  return {
    success: true,
    message: archivedAny
      ? "Archived " + archiveName + " (Collection, Sales, Expenses) to Google Drive"
      : "No data found for " + dateStr + " — nothing archived",
    date: dateStr,
    archived: archivedAny,
    data: results
  };
}

/**
 * Returns the list of dates that have been archived.
 */
function getArchiveStatus() {
  var props = PropertiesService.getScriptProperties();
  var archivedDates = [];
  try { archivedDates = JSON.parse(props.getProperty("ARCHIVED_DATES") || "[]"); } catch(e) { archivedDates = []; }
  return { success: true, data: { archivedDates: archivedDates } };
}

/**
 * Sets up (or resets) a daily midnight IST time-based trigger for archivePreviousDayData.
 * Run once from Apps Script editor OR called automatically via setupMaster.
 */
function setupDailyArchiveTrigger() {
  // Remove any existing archive trigger to avoid duplicates
  var triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function(t) {
    if (t.getHandlerFunction() === 'archivePreviousDayData') {
      ScriptApp.deleteTrigger(t);
    }
  });

  // Daily trigger at 00:00–01:00 (uses script timezone, configured as Asia/Kolkata)
  ScriptApp.newTrigger('dailyMidnightRoutine')
    .timeBased()
    .atHour(0)
    .nearMinute(5)
    .everyDays(1)
    .create();

  Logger.log("✅ Daily trigger created — fires at ~12:05 AM every day (archive + daily sheet prep)");
  return { success: true, message: "Daily trigger configured for midnight IST (archive + daily spreadsheet creation)" };
}

function cleanupAllDailySheets() {
  try {
    loadConfigFromProperties();
    if (CONFIG.COLLECTION_DB_ID) {
      var ssCol = SpreadsheetApp.openById(CONFIG.COLLECTION_DB_ID);
      deleteDailySheets(ssCol);
    }
    if (CONFIG.CUSTOMER_DB_ID) {
      var ssCust = SpreadsheetApp.openById(CONFIG.CUSTOMER_DB_ID);
      deleteDailySheets(ssCust);
    }
    if (CONFIG.EXPENSE_DB_ID) {
      var ssExp = SpreadsheetApp.openById(CONFIG.EXPENSE_DB_ID);
      deleteDailySheets(ssExp);
    }
  } catch(e) {
    logErrorToSheets("cleanupAllDailySheets error: " + e.toString());
  }
}

/**
 * Combined daily midnight routine.
 * Called by the daily trigger at 12:05 AM IST.
 * 1. Archives yesterday's data (old archive system)
 * 2. Prepares today's daily collection spreadsheet
 * 3. Verifies yesterday's daily spreadsheet
 */
function dailyMidnightRoutine() {
  Logger.log("🌙 Daily midnight routine starting...");

  // 1. Archive yesterday (existing system)
  try {
    archivePreviousDayData();
  } catch(e) {
    logErrorToSheets("dailyMidnightRoutine archive error: " + e.toString());
  }

  // 2. Prepare today's daily collection spreadsheet
  try {
    prepareDailySpreadsheet();
  } catch(e) {
    logErrorToSheets("dailyMidnightRoutine prepareDailySpreadsheet error: " + e.toString());
  }

  // 3. Verify yesterday's daily spreadsheet
  try {
    var yesterday = new Date(new Date().getTime() - 24 * 60 * 60 * 1000);
    var yesterdayStr = Utilities.formatDate(yesterday, Session.getScriptTimeZone(), "yyyy-MM-dd");
    var verifyResult = verifyDailySpreadsheet({ date: yesterdayStr });
    if (verifyResult.data && !verifyResult.data.isConsistent) {
      Logger.log("⚠️ Yesterday's daily spreadsheet is inconsistent: " + verifyResult.data.message);
      // Auto-resync if inconsistent
      resyncDailySpreadsheet({ date: yesterdayStr });
      Logger.log("✅ Auto-resynced yesterday's daily spreadsheet.");
    }
  } catch(e) {
    logErrorToSheets("dailyMidnightRoutine verify error: " + e.toString());
  }

  Logger.log("🌙 Daily midnight routine completed.");
}
