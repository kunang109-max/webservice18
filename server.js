import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { URL } from 'node:url';

const PORT = process.env.PORT || 3000;

function ensureWritableDir(preferred, fallback = './data') {
  const p = path.resolve(preferred || fallback);
  try {
    fs.mkdirSync(p, { recursive: true });
    fs.accessSync(p, fs.constants.W_OK);
    return p;
  } catch (err) {
    const f = path.resolve(fallback);
    console.warn(`[V29] Cannot write ${p}: ${err.message}. Fallback to ${f}`);
    fs.mkdirSync(f, { recursive: true });
    return f;
  }
}

const DATA_DIR = ensureWritableDir(process.env.DATA_DIR || './data', './data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const BACKUP_DIR = ensureWritableDir(process.env.BACKUP_DIR || path.join(DATA_DIR, 'backups'), path.join(DATA_DIR, 'backups'));
const BACKUP_ADMIN_TOKEN = process.env.BACKUP_ADMIN_TOKEN || 'BRONTOBACKUP';
const BACKUP_KEEP_LAST = Number(process.env.BACKUP_KEEP_LAST || 50);
const AUTO_BACKUP_ENABLED = String(process.env.AUTO_BACKUP_ENABLED || 'true').toLowerCase() !== 'false';
const AUTO_BACKUP_INTERVAL_MINUTES = Number(process.env.AUTO_BACKUP_INTERVAL_MINUTES || 30);

// V30 DATA SIZE CONTROL
// Prevent huge base64 images from making db.json too large.
const MAX_IMAGE_DATA_URL_LENGTH = Number(process.env.MAX_IMAGE_DATA_URL_LENGTH || 120000);
const MAX_SLIP_DATA_URL_LENGTH = Number(process.env.MAX_SLIP_DATA_URL_LENGTH || 450000);
const STORE_PRODUCT_IMAGES = String(process.env.STORE_PRODUCT_IMAGES || 'true').toLowerCase() !== 'false';
const STORE_SLIP_IMAGES = String(process.env.STORE_SLIP_IMAGES || 'true').toLowerCase() !== 'false';

function compactDataUrl(value = '', maxLen = MAX_IMAGE_DATA_URL_LENGTH, keep = true) {
  const v = String(value || '');
  if (!v) return '';
  if (!keep) return '';
  if (!v.startsWith('data:image/')) return v; // keep normal URL
  return v.length <= maxLen ? v : '';
}
function compactProductImage(value = '') {
  return compactDataUrl(value, MAX_IMAGE_DATA_URL_LENGTH, STORE_PRODUCT_IMAGES);
}
function compactSlipImage(value = '') {
  return compactDataUrl(value, MAX_SLIP_DATA_URL_LENGTH, STORE_SLIP_IMAGES);
}
function compactOrderItem(item = {}) {
  const { imageUrl, imageDataUrl, optionConfig, productImage, ...rest } = item || {};
  return {
    ...rest,
    productId: rest.productId || rest.id || '',
    category: rest.category || '',
    nameTh: rest.nameTh || rest.name || rest.title || '',
    nameEn: rest.nameEn || '',
    qty: Math.max(1, Number(rest.qty || 1)),
    unitBase: Number(rest.unitBase ?? rest.price ?? 0),
    total: Number(rest.total ?? rest.unitBase ?? rest.price ?? 0),
    options: rest.options || {},
    note: rest.note || '',
    itemStatus: canonicalStatus(rest.itemStatus || rest.status || 'received'),
  };
}
function compactOrderForStorage(order = {}) {
  return {
    ...order,
    items: Array.isArray(order.items) ? order.items.map(compactOrderItem) : [],
    slipDataUrl: compactSlipImage(order.slipDataUrl || ''),
  };
}
function compactOrderForPrint(order = {}) {
  const copy = compactOrderForStorage(order);
  delete copy.slipDataUrl;
  delete copy.latestGps;
  delete copy.gpsHistory;
  return copy;
}
function findCatalogProduct(db, item = {}) {
  return (db.products || []).find(p =>
    (item.productId && p.id === item.productId) ||
    (item.id && p.id === item.id) ||
    (item.nameTh && p.nameTh === item.nameTh) ||
    (item.nameEn && p.nameEn === item.nameEn)
  );
}
function normalizeOrderItemsFromCatalog(db, items = []) {
  return (Array.isArray(items) ? items : []).map(raw => {
    const product = findCatalogProduct(db, raw) || {};
    const qty = Math.max(1, Number(raw.qty || 1));
    const options = raw.options || {};
    const toppings = Array.isArray(options.toppings) ? options.toppings : [];
    const productToppings = Array.isArray(product.toppings) ? product.toppings : [];
    const toppingTotal = toppings.reduce((sum, t) => {
      const found = productToppings.find(x => x.value === t || x.label === t);
      return sum + Number(found?.price || 0);
    }, 0);
    const unitBase = Number(raw.unitBase ?? product.price ?? raw.price ?? raw.total ?? 0);
    const unitTotal = Number(raw.total ?? (unitBase + toppingTotal));
    return compactOrderItem({
      ...raw,
      productId: raw.productId || product.id || raw.id || '',
      category: raw.category || product.category || '',
      nameTh: raw.nameTh || product.nameTh || raw.name || raw.title || '',
      nameEn: raw.nameEn || product.nameEn || '',
      unitBase,
      total: unitTotal,
      qty,
      options,
      note: raw.note || '',
      itemStatus: canonicalStatus(raw.itemStatus || 'received'),
    });
  });
}
function syncItemStatuses(order = {}, status = order.status || 'received') {
  const st = canonicalStatus(status);
  order.items = (Array.isArray(order.items) ? order.items : []).map(item => ({ ...compactOrderItem(item), itemStatus: st }));
  order.itemStatusSummary = {
    status: st,
    label: statusLabel(st),
    totalItems: order.items.reduce((sum, item) => sum + Number(item.qty || 1), 0),
    productNames: order.items.map(i => i.nameTh || i.nameEn || i.productId || '-').filter(Boolean),
    updatedAt: now(),
  };
  return order;
}



function uid(){ return Math.random().toString(36).slice(2) + Date.now().toString(36); }
function now(){ return new Date().toISOString(); }
function money(v){ return `฿${Number(v || 0).toLocaleString('th-TH')}`; }
function secretHash(v=''){ return crypto.createHash('sha256').update(String(v||'').trim()).digest('hex'); }
function safeName(s=''){ return String(s||'').replace(/[^a-zA-Z0-9ก-๙_.-]/g,'-').slice(0,80) || 'file'; }

function defaultDb(){
  return { users:[], orders:[], products:[], categories:[], discounts:[], members:[], employees:[], employeeDiscountCodes:[], settings:null, printQueue:[], pickupConfirmations:[], backupHistory:[], gpsLocations:[], staffUsers:[] };
}
function defaultSettings(){
  return {
    memberVerification:{ enabled:true, requireCode:true, bindLineUser:true, allowMemberNoSlip:true },
    pickup:{ minMinutes:20, points:['Bronto Station','Somapa School','SIT','NDS1','NDS2'], allowOther:true, fulfillmentModes:['pickup','delivery'], deliveryFee:0 },
    payment:{ methods:['promptpay','cash','coupon'], defaultMethod:'promptpay', splitPaymentEnabled:true, couponPaymentEnabled:true },
    coupons:[],
    security:{ productPermission:'products', settingsPermission:'settings' },
    order:{ minItems:2, acceptAfterSlipOnly:true, generatePickupBarcode:true },
    employeeDiscount:{ enabled:true, requireEmployeeCode:false, flow:'name_department_generate_code', generatedCodeSeconds:30, generatedCodePrefix:'STAFF', selfRegisterEnabled:true, selfRegisterAccessCode:'BRONTOSTAFF', selfRegisterAutoActive:true, bindLineUser:false },
    printAgent:{ enabled:true, autoQueueNewOrders:true, printerType:'thermal-usb', printerIp:'', printerPort:9100, copies:1 },
    shopHours:{ enabled:true, open:'07:00', close:'17:00', pickupIntervalMinutes:5, closedDays:[], timezone:'Asia/Bangkok' },
    tracking:{ enabled:true, statuses:['received','making','ready','completed'], gpsEnabled:true, requireTrackingToken:false },
    notifications:{ linePushEnabled:true, pushStatuses:['received','making','ready','completed'], soundText:'ออเดอร์มาแล้ว' },
  };
}
function mergeSettings(current={}, patch={}){
  const base = defaultSettings();
  return {
    ...base, ...current, ...patch,
    memberVerification:{...base.memberVerification, ...(current?.memberVerification||{}), ...(patch?.memberVerification||{})},
    pickup:{...base.pickup, ...(current?.pickup||{}), ...(patch?.pickup||{})},
    payment:{...base.payment, ...(current?.payment||{}), ...(patch?.payment||{})},
    coupons:Array.isArray(patch?.coupons) ? patch.coupons : (Array.isArray(current?.coupons) ? current.coupons : base.coupons),
    security:{...base.security, ...(current?.security||{}), ...(patch?.security||{})},
    order:{...base.order, ...(current?.order||{}), ...(patch?.order||{})},
    employeeDiscount:{...base.employeeDiscount, ...(current?.employeeDiscount||{}), ...(patch?.employeeDiscount||{})},
    printAgent:{...base.printAgent, ...(current?.printAgent||{}), ...(patch?.printAgent||{})},
    shopHours:{...base.shopHours, ...(current?.shopHours||{}), ...(patch?.shopHours||{})},
    tracking:{...base.tracking, ...(current?.tracking||{}), ...(patch?.tracking||{})},
    notifications:{...base.notifications, ...(current?.notifications||{}), ...(patch?.notifications||{})},
  };
}
function normalizeDb(db={}){
  const d = {...defaultDb(), ...(db||{})};
  for(const k of ['users','orders','products','categories','discounts','members','employees','employeeDiscountCodes','printQueue','pickupConfirmations','backupHistory','gpsLocations','staffUsers']){
    d[k] = Array.isArray(d[k]) ? d[k] : [];
  }
  d.settings = mergeSettings(d.settings || {});
  if(!d.staffUsers) d.staffUsers = [];
  if(!Array.isArray(d.staffUsers)) d.staffUsers = [];
  if(!d.staffUsers.length){
    d.staffUsers = [
      normalizeStaffUser({id:'owner-demo', name:'Owner', username:'admin', password:'admin123', role:'owner'}),
      normalizeStaffUser({id:'staff-demo', name:'Barista', username:'staff', password:'staff123', role:'staff'})
    ];
  } else {
    d.staffUsers = d.staffUsers.map(u => normalizeStaffUser(u,u));
  }
  return d;
}
function atomicWrite(file, data){
  const tmp = `${file}.tmp-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}
function readDb(){
  try { return normalizeDb(JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); }
  catch { return normalizeDb(defaultDb()); }
}
function writeDb(db){
  const d = normalizeDb(db);
  atomicWrite(DB_FILE, d);
  maybeAutoBackup(d);
}
if(!fs.existsSync(DB_FILE)) atomicWrite(DB_FILE, defaultDb());

const STATUS_ALIASES = { pending_payment:'received', payment_review:'received', paid:'received', accepted:'received', pickup_confirmed:'completed', done:'completed', success:'completed' };
const TRACKING_STATUSES = ['received','making','ready','completed'];
function canonicalStatus(s='received'){ s=String(s||'received'); return STATUS_ALIASES[s] || s; }
function statusLabel(s){ return ({received:'รับออเดอร์',making:'กำลังทำ',ready:'พร้อมรับ',completed:'สำเร็จ',cancelled:'ยกเลิก'}[canonicalStatus(s)] || s); }
function statusDesc(s){ return ({received:'ระบบรับออเดอร์แล้ว',making:'กำลังทำเครื่องดื่ม',ready:'พร้อมรับสินค้า',completed:'สำเร็จ'}[canonicalStatus(s)] || ''); }
function orderNo(db){ return `BRT-${String((db.orders?.length || 0) + 1).padStart(3,'0')}`; }
function generatePickupToken(){ return Math.random().toString(36).slice(2,10).toUpperCase(); }
function makePickupBarcodeValue(orderNo, token){ return `BRONTO|${orderNo}|${token}`; }
function parsePickupBarcode(v=''){
  const raw = String(v||'').trim();
  const p = raw.split('|').map(x=>String(x||'').trim());
  if((p[0]||'').toUpperCase()==='BRONTO'){
    if((p[1]||'').toUpperCase()==='PICKUP') return { orderNo:p[2]||'', pickupToken:p[3]||'' };
    return { orderNo:p[1]||'', pickupToken:p[2]||'' };
  }
  try{
    if(raw.startsWith('http://') || raw.startsWith('https://')){
      const u = new URL(raw);
      return { orderNo:u.searchParams.get('orderNo')||'', pickupToken:u.searchParams.get('token')||u.searchParams.get('pickupToken')||'' };
    }
  }catch{}
  return { orderNo:'', pickupToken:raw };
}
function ensureOrderTracking(order){
  order.status = canonicalStatus(order.status || 'received');
  order.trackingToken = order.trackingToken || order.pickupToken || generatePickupToken();
  order.pickupToken = order.pickupToken || order.trackingToken;
  order.pickupBarcodeValue = order.pickupBarcodeValue || makePickupBarcodeValue(order.orderNo, order.pickupToken);
  order.trackingUrl = `${process.env.LIFF_URL || process.env.FRONTEND_URL || ''}#/tracking/${order.orderNo}?token=${order.trackingToken}`;
  order.pickupUrl = `${process.env.LIFF_URL || process.env.FRONTEND_URL || ''}#/pickup/${order.orderNo}?token=${order.pickupToken}`;
  order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [];
  if(!order.statusHistory.length) order.statusHistory.push({ status:order.status, label:statusLabel(order.status), at:order.createdAt||now(), by:'system', note:'created' });
  return order;
}
function addStatusHistory(order,status,by='staff',note=''){
  order.statusHistory = Array.isArray(order.statusHistory) ? order.statusHistory : [];
  order.statusHistory.push({ status:canonicalStatus(status), label:statusLabel(status), at:now(), by, note });
}
function latestGpsForOrder(db, orderNo){
  return (db.gpsLocations||[]).filter(x=>x.orderNo===orderNo).sort((a,b)=>String(b.at).localeCompare(String(a.at)))[0] || null;
}
function gpsHistoryForOrder(db, orderNo, limit=100){
  return (db.gpsLocations||[]).filter(x=>x.orderNo===orderNo).sort((a,b)=>String(b.at).localeCompare(String(a.at))).slice(0, Math.min(Number(limit||100),500));
}
function updateOrderLiveTracking(order, patch={}){
  order.liveTracking = { enabled:false, startedAt:'', stoppedAt:'', lastAt:'', by:'', intervalSec:10, ...(order.liveTracking||{}), ...(patch||{}) };
  return order.liveTracking;
}
function buildPrintJob(order){
  return { id:uid(), orderId:order.id, orderNo:order.orderNo, status:'queued', tries:0, createdAt:now(), updatedAt:now(), orderSnapshot:compactOrderForPrint(order) };
}
function queueOrderPrintIfEnabled(db, order){
  const settings = mergeSettings(db.settings);
  if(!settings.printAgent.enabled || !settings.printAgent.autoQueueNewOrders) return null;
  if((db.printQueue||[]).some(j=>j.orderId===order.id && j.status==='queued')) return null;
  const job = buildPrintJob(order);
  db.printQueue.unshift(job);
  return job;
}

function sanitizeMember(m={}){ const {verifyCodeHash,pinHash,memberCodeHash,...safe}=m; safe.hasVerifyCode=Boolean(verifyCodeHash||pinHash||memberCodeHash); return safe; }
function sanitizeEmployee(e={}){ const {verifyCodeHash,pinHash,employeeCodeHash,...safe}=e; safe.department=safe.department||safe.role||''; safe.hasVerifyCode=Boolean(verifyCodeHash||pinHash||employeeCodeHash); return safe; }
function normalizeMember(body={}, existing={}){
  const secret = body.verifyCode ?? body.pin ?? body.memberCode ?? '';
  const points = Number(body.points ?? existing.points ?? 0);
  const m = {...existing, id:body.id||existing.id||uid(), name:String(body.name ?? existing.name ?? '').trim(), phone:String(body.phone ?? existing.phone ?? '').trim(), email:String(body.email ?? existing.email ?? '').trim(), lineId:String(body.lineId ?? body.lineID ?? existing.lineId ?? '').trim(), department:String(body.department ?? existing.department ?? '').trim(), points, tier:body.tier||existing.tier||(points>=300?'Gold':points>=100?'Silver':'Bronze'), note:String(body.note ?? existing.note ?? '').trim(), active:body.active===undefined?(existing.active===false?false:true):Boolean(body.active), requireVerifyCode:body.requireVerifyCode===undefined?(existing.requireVerifyCode===false?false:true):Boolean(body.requireVerifyCode), allowNoSlip:body.allowNoSlip===undefined?(existing.allowNoSlip===false?false:true):Boolean(body.allowNoSlip), boundLineUserId:body.boundLineUserId ?? existing.boundLineUserId ?? '', updatedAt:now()};
  if(String(secret||'').trim()) m.verifyCodeHash=secretHash(secret);
  return m;
}
function verifyCodeFor(entity, code=''){
  const h = secretHash(code);
  return Boolean(code && (entity.verifyCodeHash===h || entity.pinHash===h || entity.memberCodeHash===h || entity.employeeCodeHash===h || entity.verifyCode===code || entity.pin===code || entity.memberCode===code || entity.employeeCode===code));
}
function normalizeEmployee(body={}, existing={}){
  const secret = body.verifyCode ?? body.pin ?? body.employeeCode ?? '';
  const e = {...existing, id:body.id||existing.id||uid(), name:String(body.name ?? existing.name ?? '').trim(), phone:String(body.phone ?? existing.phone ?? '').trim(), lineId:String(body.lineId ?? body.lineID ?? existing.lineId ?? '').trim(), department:String(body.department ?? body.role ?? existing.department ?? existing.role ?? '').trim(), employeeCode:String(body.employeeCode ?? existing.employeeCode ?? '').trim(), active:body.active===undefined?(existing.active===false?false:true):Boolean(body.active), updatedAt:now()};
  if(String(secret||'').trim()) e.employeeCodeHash=secretHash(secret);
  return e;
}
function defaultOptionConfig(){ return { sweetnessEnabled:true, iceEnabled:true, toppingsEnabled:true, sweetnessOptions:['0%','25%','50%','75%','100%'], iceOptions:['ใส่น้ำแข็ง','แยกน้ำแข็ง'], toppings:[] }; }
function normalizeOptionConfig(input={}, existing={}){
  const b={...defaultOptionConfig(), ...(existing||{}), ...(input||{})};
  return { sweetnessEnabled:b.sweetnessEnabled!==false, iceEnabled:b.iceEnabled!==false, toppingsEnabled:b.toppingsEnabled!==false, sweetnessOptions:Array.isArray(b.sweetnessOptions)&&b.sweetnessOptions.length?b.sweetnessOptions:defaultOptionConfig().sweetnessOptions, iceOptions:Array.isArray(b.iceOptions)&&b.iceOptions.length?b.iceOptions:defaultOptionConfig().iceOptions, toppings:Array.isArray(b.toppings)?b.toppings:[] };
}
function normalizeProduct(body={}, existing={}){
  return {...existing, id:body.id||existing.id||uid(), category:String(body.category ?? existing.category ?? 'กาแฟ').trim(), nameTh:String(body.nameTh ?? existing.nameTh ?? '').trim(), nameEn:String(body.nameEn ?? existing.nameEn ?? '').trim(), price:Number(body.price ?? existing.price ?? 0), imageUrl:compactProductImage(body.imageUrl ?? existing.imageUrl ?? ''), badge:String(body.badge ?? existing.badge ?? '').trim(), available:body.available===undefined?(existing.available===false?false:true):Boolean(body.available), desc:String(body.desc ?? existing.desc ?? '').trim(), imageColor:body.imageColor ?? existing.imageColor ?? '#fff4e8', toppings:Array.isArray(body.toppings)?body.toppings:(Array.isArray(existing.toppings)?existing.toppings:[]), optionConfig:normalizeOptionConfig(body.optionConfig||{}, existing.optionConfig||{}), updatedAt:now()};
}
function normalizeCategory(body={}, existing={}){
  return {...existing, id:body.id||existing.id||uid(), name:String(body.name ?? existing.name ?? '').trim(), imageUrl:compactProductImage(body.imageUrl ?? existing.imageUrl ?? ''), optionConfig:normalizeOptionConfig(body.optionConfig||{}, existing.optionConfig||{}), updatedAt:now()};
}
function normalizeDiscount(body={}, existing={}){
  return {...existing, id:body.id||existing.id||uid(), code:String(body.code ?? existing.code ?? '').trim().toUpperCase(), name:String(body.name ?? existing.name ?? '').trim(), type:body.type||existing.type||'fixed', value:Number(body.value ?? existing.value ?? 0), minAmount:Number(body.minAmount ?? existing.minAmount ?? 0), allowedCategories:Array.isArray(body.allowedCategories)?body.allowedCategories:(existing.allowedCategories||[]), employeeOnly:body.employeeOnly===undefined?Boolean(existing.employeeOnly):Boolean(body.employeeOnly), requiresEmployeeVerification:body.requiresEmployeeVerification===undefined?Boolean(existing.requiresEmployeeVerification||existing.employeeOnly):Boolean(body.requiresEmployeeVerification), maxUsesPerEmployeePerDay:Number(body.maxUsesPerEmployeePerDay ?? existing.maxUsesPerEmployeePerDay ?? 0), active:body.active===undefined?(existing.active===false?false:true):Boolean(body.active), updatedAt:now()};
}

function defaultStaffPermissions(role='staff'){
  if(role==='owner' || role==='admin') return ['orders','products','members','employees','settings','reports','security','liveGps'];
  return ['orders','liveGps'];
}
function sanitizeStaffUser(u={}){
  const {password,passwordHash,...safe}=u;
  safe.permissions = Array.isArray(safe.permissions) && safe.permissions.length ? safe.permissions : defaultStaffPermissions(safe.role||'staff');
  return safe;
}
function normalizeStaffUser(body={}, existing={}){
  const role = body.role || existing.role || 'staff';
  const u = {
    ...existing,
    id: body.id || existing.id || uid(),
    name: String(body.name ?? existing.name ?? '').trim(),
    username: String(body.username ?? existing.username ?? '').trim(),
    role,
    permissions: Array.isArray(body.permissions) ? body.permissions : (Array.isArray(existing.permissions) ? existing.permissions : defaultStaffPermissions(role)),
    active: body.active === undefined ? (existing.active === false ? false : true) : Boolean(body.active),
    updatedAt: now(),
  };
  const pass = body.password || '';
  if(pass) u.passwordHash = secretHash(pass);
  return u;
}
function verifyStaffPassword(user={}, password=''){
  if(!user) return false;
  if(user.passwordHash) return user.passwordHash === secretHash(password);
  return Boolean(user.password && user.password === password);
}

function upsert(list,item){ const i=list.findIndex(x=>x.id===item.id); if(i>=0) list[i]=item; else list.unshift(item); return item; }
function counts(db){ return {orders:db.orders.length, products:db.products.length, categories:db.categories.length, discounts:db.discounts.length, members:db.members.length, employees:db.employees.length, printQueue:db.printQueue.length, gpsLocations:db.gpsLocations.length}; }

function backupName(reason='manual'){ const d=new Date(); const pad=n=>String(n).padStart(2,'0'); return `bronto-backup-${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${safeName(reason)}.json`; }
function listBackupFiles(){
  fs.mkdirSync(BACKUP_DIR,{recursive:true});
  return fs.readdirSync(BACKUP_DIR).filter(n=>n.startsWith('bronto-backup-')&&n.endsWith('.json')).map(name=>{ const file=path.join(BACKUP_DIR,name); const st=fs.statSync(file); return {name,sizeBytes:st.size,createdAt:st.birthtime.toISOString(),modifiedAt:st.mtime.toISOString()}; }).sort((a,b)=>b.modifiedAt.localeCompare(a.modifiedAt));
}
function pruneBackups(){ for(const f of listBackupFiles().slice(Math.max(1,BACKUP_KEEP_LAST))) try{fs.unlinkSync(path.join(BACKUP_DIR,f.name));}catch{} }
function createBackup(reason='manual', db=readDb()){ const payload={version:'bronto-backup-v29-no-npm',createdAt:now(),reason:safeName(reason),counts:counts(db),data:db}; const name=backupName(reason); atomicWrite(path.join(BACKUP_DIR,name), payload); pruneBackups(); return {fileName:name,createdAt:payload.createdAt,reason:payload.reason,counts:payload.counts}; }
function latestAutoBackupTime(){ const f=listBackupFiles().filter(x=>x.name.includes('-auto'))[0]; return f ? new Date(f.modifiedAt).getTime() : 0; }
function maybeAutoBackup(db){ if(!AUTO_BACKUP_ENABLED) return; try{ const last=latestAutoBackupTime(); if(!last || Date.now()-last >= Math.max(1,AUTO_BACKUP_INTERVAL_MINUTES)*60000) createBackup('auto',db); }catch(e){ console.error('auto backup failed',e.message); } }
function validateImport(payload){ const data = payload?.data || payload?.backup?.data || payload; if(!data || typeof data!=='object') throw new Error('Invalid backup'); return normalizeDb({...defaultDb(), ...data}); }

async function lineApi(pathName,payload){
  const token=process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if(!token) throw new Error('LINE_CHANNEL_ACCESS_TOKEN missing');
  const res=await fetch(`https://api.line.me${pathName}`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(payload)});
  const text=await res.text();
  if(!res.ok) throw new Error(`LINE API ${res.status}: ${text}`);
  try{return JSON.parse(text)}catch{return {}}
}
function flexOrder(order,title='รับออเดอร์'){
  ensureOrderTracking(order);
  const items=(order.items||[]).map(i=>`${i.qty||1}x ${i.nameTh||i.nameEn||'-'}`).join('\n');
  const fulfillText = order.fulfillmentType==='delivery' ? `Delivery: ${order.deliveryAddress||order.pickupPoint||'-'}` : `Pick up: ${order.pickupPoint||'-'}`;
  const payText = order.paymentMethod==='split' ? 'แบ่งจ่ายหลายประเภท' : (({promptpay:'PromptPay',cash:'เงินสด',coupon:'Coupon'}[order.paymentMethod] || order.paymentMethod || 'PromptPay'));
  const trackingUri = order.trackingUrl || `${process.env.LIFF_URL||process.env.FRONTEND_URL||''}#/tracking/${order.orderNo}${order.trackingToken?'?token='+order.trackingToken:''}`;
  const pickupUri = order.pickupUrl || `${process.env.LIFF_URL||process.env.FRONTEND_URL||''}#/pickup/${order.orderNo}${order.pickupToken?'?token='+order.pickupToken:''}`;
  return { type:'flex', altText:`${title} ${order.orderNo}`, contents:{ type:'bubble', size:'mega', header:{type:'box',layout:'vertical',backgroundColor:'#0A4E9D',contents:[{type:'text',text:'BRONTO STATION',color:'#FFFFFF',weight:'bold',size:'lg'},{type:'text',text:title,color:'#B4DF3E',size:'sm'}]}, body:{type:'box',layout:'vertical',spacing:'md',contents:[{type:'text',text:order.orderNo,weight:'bold',size:'xxl',color:'#FF7F16'},{type:'text',text:items||'-',wrap:true,size:'sm'},{type:'separator'},{type:'box',layout:'horizontal',contents:[{type:'text',text:'ยอดรวม',weight:'bold'},{type:'text',text:money(order.total),align:'end',weight:'bold',color:'#0A4E9D'}]},{type:'text',text:`สถานะ: ${statusLabel(order.status)}`,size:'sm',color:'#6B7280'},{type:'text',text:fulfillText,size:'sm',color:'#6B7280',wrap:true},{type:'text',text:`ชำระเงิน: ${payText}`,size:'sm',color:'#6B7280'}]}, footer:{type:'box',layout:'vertical',spacing:'sm',contents:[{type:'button',style:'primary',color:'#FF7F16',action:{type:'uri',label:'ดูสถานะ',uri:trackingUri}},{type:'button',style:'secondary',action:{type:'uri',label:'QR รับสินค้า',uri:pickupUri}}]}}};
}
async function pushOrderAndMark(order,title){
  const settings=mergeSettings(readDb().settings);
  const st=canonicalStatus(order.status);
  if(process.env.LINE_PUSH_ENABLED==='false' || settings.notifications?.linePushEnabled===false) return {ok:true,skipped:true,reason:'LINE_PUSH_DISABLED'};
  if(!(settings.notifications?.pushStatuses||TRACKING_STATUSES).includes(st)) return {ok:true,skipped:true,reason:'STATUS_NOT_PUSHED'};
  if(!order.lineUserId) return {ok:false,error:'NO_LINE_USER_ID'};
  try{ await lineApi('/v2/bot/message/push',{to:order.lineUserId,messages:[flexOrder(order,title||statusLabel(st))]}); order.lastLinePushError=''; order.lastLinePushAt=now(); return {ok:true}; }
  catch(err){ order.lastLinePushError=err.message; order.lastLinePushAt=now(); return {ok:false,error:err.message}; }
}

function send(res,status,data,headers={}){
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  res.writeHead(status, {'Content-Type': typeof data==='string'?'text/plain; charset=utf-8':'application/json; charset=utf-8', 'Access-Control-Allow-Origin':'*', 'Access-Control-Allow-Methods':'GET,POST,PUT,PATCH,DELETE,OPTIONS', 'Access-Control-Allow-Headers':'Content-Type, Authorization, X-Requested-With, Accept, Origin, x-backup-token', ...headers});
  res.end(body);
}
function notFound(res){ send(res,404,{error:'Not found'}); }
async function readBody(req){
  let raw=''; for await (const chunk of req) raw += chunk;
  if(!raw) return {};
  try{return JSON.parse(raw)}catch{return {rawBody:raw}};
}
function authBackup(req,url,body){
  const h=req.headers['x-backup-token'] || '';
  const auth=req.headers.authorization || '';
  const bearer=auth.startsWith('Bearer ')?auth.slice(7):'';
  const token=String(h || bearer || url.searchParams.get('token') || body?.token || '').trim();
  return token === BACKUP_ADMIN_TOKEN || !BACKUP_ADMIN_TOKEN;
}

function match(pathname, pattern){
  const names=[];
  const rx='^'+pattern.replace(/:[^/]+/g,m=>{names.push(m.slice(1));return '([^/]+)';})+'$';
  const m=pathname.match(new RegExp(rx));
  if(!m) return null;
  return Object.fromEntries(names.map((n,i)=>[n,decodeURIComponent(m[i+1])]));
}

const server = http.createServer(async (req,res)=>{
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  const method = req.method || 'GET';
  if(method==='OPTIONS') return send(res,204,'');
  try{
    let db = readDb();
    let body = method==='GET' ? {} : await readBody(req);

    if(p==='/' && method==='GET') return send(res,200,{ok:true,name:'Bronto Backend V33 Coupon Split Payment',apiBase:'/api/v1'});
    if(p==='/api/v1/health' && method==='GET') return send(res,200,{ok:true,status:'healthy',version:'v33-coupon-split-payment',time:now()});
    if(p==='/api/v1/deploy-check' && method==='GET') return send(res,200,{ok:true,version:'v33-coupon-split-payment',dataDir:DATA_DIR,backupDir:BACKUP_DIR,dbFile:DB_FILE,hasDbFile:fs.existsSync(DB_FILE),linePushEnabled:process.env.LINE_PUSH_ENABLED!=='false',maxImageDataUrlLength:MAX_IMAGE_DATA_URL_LENGTH,maxSlipDataUrlLength:MAX_SLIP_DATA_URL_LENGTH,storeProductImages:STORE_PRODUCT_IMAGES,storeSlipImages:STORE_SLIP_IMAGES,time:now()});

    if(p.startsWith('/api/v1/backup/')){
      if(!authBackup(req,url,body)) return send(res,401,{ok:false,error:'Unauthorized backup access'});
      if(p==='/api/v1/backup/status' && method==='GET') return send(res,200,{ok:true,dataDir:DATA_DIR,backupDir:BACKUP_DIR,backupKeepLast:BACKUP_KEEP_LAST,autoBackupEnabled:AUTO_BACKUP_ENABLED,counts:counts(db),latestBackups:listBackupFiles().slice(0,5)});
      if(p==='/api/v1/backup/create' && method==='POST') return send(res,200,{ok:true,backup:createBackup(body.reason||'manual',db)});
      if(p==='/api/v1/backup/export' && method==='GET') return send(res,200,{version:'bronto-export-v29',exportedAt:now(),counts:counts(db),data:db},{'Content-Disposition': url.searchParams.get('download')?'attachment; filename="bronto-export-v29.json"':undefined});
      if(p==='/api/v1/backup/list' && method==='GET') return send(res,200,{ok:true,backups:listBackupFiles()});
      let m=match(p,'/api/v1/backup/download/:fileName');
      if(m && method==='GET'){ const file=path.join(BACKUP_DIR,path.basename(m.fileName)); if(!fs.existsSync(file)) return send(res,404,{error:'Backup not found'}); return send(res,200,fs.readFileSync(file,'utf8'),{'Content-Disposition':`attachment; filename="${path.basename(file)}"`,'Content-Type':'application/json'}); }
      m=match(p,'/api/v1/backup/import');
      if(p==='/api/v1/backup/import' && method==='POST'){ const before=createBackup('before-import',db); const next=validateImport(body); atomicWrite(DB_FILE,next); const after=createBackup('after-import',next); return send(res,200,{ok:true,counts:counts(next),beforeBackup:before,afterBackup:after}); }
      m=match(p,'/api/v1/backup/restore/:fileName');
      if(m && method==='POST'){ const file=path.join(BACKUP_DIR,path.basename(m.fileName)); if(!fs.existsSync(file)) return send(res,404,{error:'Backup not found'}); const before=createBackup('before-restore',db); const next=validateImport(JSON.parse(fs.readFileSync(file,'utf8'))); atomicWrite(DB_FILE,next); const after=createBackup('after-restore',next); return send(res,200,{ok:true,counts:counts(next),beforeBackup:before,afterBackup:after}); }
      m=match(p,'/api/v1/backup/delete/:fileName');
      if(m && method==='DELETE'){ const file=path.join(BACKUP_DIR,path.basename(m.fileName)); if(fs.existsSync(file)) fs.unlinkSync(file); return send(res,200,{ok:true,backups:listBackupFiles()}); }
    }

    if(p==='/api/v1/users/liff-login' && method==='POST'){
      const lineUserId=body.lineUserId || body.profile?.lineUserId || body.userId || '';
      const displayName=body.displayName || body.profile?.displayName || 'LINE Customer';
      const pictureUrl=body.pictureUrl || body.profile?.pictureUrl || '';
      let user=db.users.find(u=>u.lineUserId===lineUserId);
      if(!user){ user={id:uid(),lineUserId,displayName,pictureUrl,createdAt:now()}; db.users.push(user); }
      else Object.assign(user,{displayName,pictureUrl,updatedAt:now()});
      writeDb(db); return send(res,200,{user});
    }

    if(p==='/api/v1/settings'){
      if(method==='GET') return send(res,200,{settings:mergeSettings(db.settings)});
      if(method==='PATCH'){ db.settings=mergeSettings(db.settings,body||{}); writeDb(db); return send(res,200,{settings:db.settings}); }
    }

    if(p==='/api/v1/staff-login' && method==='POST'){
      const username=String(body.username||'').trim();
      const password=String(body.password||'');
      const user=(db.staffUsers||[]).find(u=>u.username===username && u.active!==false);
      if(!verifyStaffPassword(user,password)) return send(res,401,{error:'Username หรือ Password ไม่ถูกต้อง'});
      return send(res,200,{staffUser:sanitizeStaffUser(user)});
    }
    if(p==='/api/v1/staff-users'){
      if(method==='GET') return send(res,200,{staffUsers:(db.staffUsers||[]).map(sanitizeStaffUser)});
      if(method==='POST'){
        const item=normalizeStaffUser(body,{id:uid(),createdAt:now(),active:true});
        if(!item.name || !item.username || !body.password) return send(res,400,{error:'name username password required'});
        if((db.staffUsers||[]).some(u=>u.username===item.username)) return send(res,409,{error:'Username already exists'});
        db.staffUsers = db.staffUsers || [];
        db.staffUsers.unshift(item);
        writeDb(db);
        return send(res,200,{staffUser:sanitizeStaffUser(item),staffUsers:db.staffUsers.map(sanitizeStaffUser)});
      }
    }
    let su=match(p,'/api/v1/staff-users/:id');
    if(su){
      const ex=(db.staffUsers||[]).find(u=>u.id===su.id);
      if(method==='PATCH'){
        if(!ex) return send(res,404,{error:'Staff user not found'});
        const item=normalizeStaffUser(body,ex);
        upsert(db.staffUsers,item);
        writeDb(db);
        return send(res,200,{staffUser:sanitizeStaffUser(item),staffUsers:db.staffUsers.map(sanitizeStaffUser)});
      }
      if(method==='DELETE'){
        db.staffUsers=(db.staffUsers||[]).filter(u=>u.id!==su.id);
        writeDb(db);
        return send(res,200,{ok:true,staffUsers:db.staffUsers.map(sanitizeStaffUser)});
      }
    }
    let lu=match(p,'/api/v1/users/:lineUserId/latest-order');
    if(lu && method==='GET'){
      const order=(db.orders||[]).filter(o=>o.lineUserId===lu.lineUserId).sort((a,b)=>String(b.createdAt||'').localeCompare(String(a.createdAt||'')))[0];
      if(!order) return send(res,404,{error:'Latest order not found'});
      ensureOrderTracking(order);
      writeDb(db);
      return send(res,200,{order});
    }

    if(p==='/api/v1/shop-hours'){
      if(method==='GET') return send(res,200,{shopHours:mergeSettings(db.settings).shopHours});
      if(method==='PATCH'){ db.settings=mergeSettings(db.settings,{shopHours:body||{}}); writeDb(db); return send(res,200,{shopHours:db.settings.shopHours,settings:db.settings}); }
    }

    if(p==='/api/v1/catalog'){
      if(method==='GET') return send(res,200,{products:db.products,categories:db.categories,discounts:db.discounts,settings:mergeSettings(db.settings)});
      if(method==='PUT'){ if(Array.isArray(body.products)) db.products=body.products.map(x=>normalizeProduct(x,x)); if(Array.isArray(body.categories)) db.categories=body.categories.map(x=>normalizeCategory(x,x)); if(Array.isArray(body.discounts)) db.discounts=body.discounts.map(x=>normalizeDiscount(x,x)); writeDb(db); return send(res,200,{products:db.products,categories:db.categories,discounts:db.discounts}); }
    }

    for(const [baseName,key,norm,required] of [['products','products',normalizeProduct,'nameTh'],['categories','categories',normalizeCategory,'name'],['discounts','discounts',normalizeDiscount,'code']]){
      if(p===`/api/v1/${baseName}`){
        if(method==='GET') return send(res,200,{[key]:db[key]});
        if(method==='POST'){ const item=norm(body,{id:uid(),createdAt:now()}); if(required && !item[required]) return send(res,400,{error:`${required} required`}); upsert(db[key],item); writeDb(db); return send(res,200,{[baseName.slice(0,-1)]:item,[key]:db[key]}); }
      }
      const m=match(p,`/api/v1/${baseName}/:id`);
      if(m){
        const existing=db[key].find(x=>x.id===m.id);
        if(method==='PATCH'){ if(!existing) return send(res,404,{error:'Not found'}); const item=norm(body,existing); upsert(db[key],item); writeDb(db); return send(res,200,{[baseName.slice(0,-1)]:item,[key]:db[key]}); }
        if(method==='DELETE'){ db[key]=db[key].filter(x=>x.id!==m.id); writeDb(db); return send(res,200,{ok:true,[key]:db[key]}); }
      }
    }

    if(p==='/api/v1/discounts/validate' && method==='POST'){
      const code=String(body.code||'').trim().toUpperCase();
      const d=db.discounts.find(x=>x.active!==false && String(x.code||'').toUpperCase()===code);
      if(!d) return send(res,200,{ok:false,error:'Discount not found'});
      return send(res,200,{ok:true,discount:d,amount:Number(d.value||0),code});
    }

    if(p==='/api/v1/members'){
      if(method==='GET') return send(res,200,{members:db.members.map(sanitizeMember)});
      if(method==='POST'){ const item=normalizeMember(body,{id:uid(),createdAt:now(),active:true}); if(!item.name) return send(res,400,{error:'Member name is required'}); upsert(db.members,item); writeDb(db); return send(res,200,{member:sanitizeMember(item),members:db.members.map(sanitizeMember)}); }
    }
    if(p==='/api/v1/members/import' && method==='POST'){ const rows=Array.isArray(body.members)?body.members:(Array.isArray(body)?body:[]); const imported=[]; for(const r of rows){ const ex=db.members.find(m=>(r.id&&m.id===r.id)||(r.phone&&m.phone===r.phone)||(r.name&&m.name===r.name)); const item=normalizeMember(r,ex||{id:uid(),createdAt:now(),active:true}); if(item.name){upsert(db.members,item); imported.push(sanitizeMember(item));}} writeDb(db); return send(res,200,{ok:true,imported:imported.length,members:db.members.map(sanitizeMember)}); }
    if(p==='/api/v1/members/verify' && method==='POST'){ const member=db.members.find(m=>m.id===(body.memberId||body.id) && m.active!==false); if(!member) return send(res,404,{verified:false,error:'Member not found'}); const code=String(body.code||body.pin||body.memberCode||'').trim(); const ok = member.requireVerifyCode===false || !mergeSettings(db.settings).memberVerification.enabled || verifyCodeFor(member,code); return send(res, ok?200:403,{verified:ok,member:ok?sanitizeMember(member):undefined,error:ok?undefined:'Member verification failed'}); }
    let mm=match(p,'/api/v1/members/:id');
    if(mm){ const ex=db.members.find(x=>x.id===mm.id||x.phone===mm.id||x.name===mm.id); if(method==='GET'){ if(!ex)return send(res,404,{error:'Member not found'}); return send(res,200,{member:sanitizeMember(ex)});} if(method==='PATCH'){ if(!ex)return send(res,404,{error:'Member not found'}); const item=normalizeMember(body,ex); upsert(db.members,item); writeDb(db); return send(res,200,{member:sanitizeMember(item),members:db.members.map(sanitizeMember)});} if(method==='DELETE'){ db.members=db.members.filter(x=>x.id!==mm.id); writeDb(db); return send(res,200,{ok:true,members:db.members.map(sanitizeMember)}); } }

    if(p==='/api/v1/employees'){
      if(method==='GET') return send(res,200,{employees:db.employees.map(sanitizeEmployee)});
      if(method==='POST'){ const item=normalizeEmployee(body,{id:uid(),createdAt:now(),active:true}); if(!item.name) return send(res,400,{error:'Employee name is required'}); upsert(db.employees,item); writeDb(db); return send(res,200,{employee:sanitizeEmployee(item),employees:db.employees.map(sanitizeEmployee)}); }
    }
    if(p==='/api/v1/employees/generate-discount-code' && method==='POST'){ const employeeId=body.employeeId||body.id||''; const emp=db.employees.find(e=>e.id===employeeId||e.employeeCode===body.employeeCode||e.name===body.name); if(!emp) return send(res,404,{error:'Employee not found'}); const code=`STAFF-${Math.random().toString(36).slice(2,8).toUpperCase()}`; const rec={id:uid(),employeeId:emp.id,employeeName:emp.name,code,createdAt:now(),expiresAt:new Date(Date.now()+30000).toISOString(),usedAt:''}; db.employeeDiscountCodes.unshift(rec); writeDb(db); return send(res,200,{ok:true,code,employee:sanitizeEmployee(emp),employeeDiscountCode:rec}); }
    let em=match(p,'/api/v1/employees/:id');
    if(em){ const ex=db.employees.find(x=>x.id===em.id); if(method==='PATCH'){ if(!ex)return send(res,404,{error:'Employee not found'}); const item=normalizeEmployee(body,ex); upsert(db.employees,item); writeDb(db); return send(res,200,{employee:sanitizeEmployee(item),employees:db.employees.map(sanitizeEmployee)});} if(method==='DELETE'){ db.employees=db.employees.filter(x=>x.id!==em.id); writeDb(db); return send(res,200,{ok:true,employees:db.employees.map(sanitizeEmployee)}); } }

    if(p==='/api/v1/orders'){
      if(method==='GET') return send(res,200,{orders:db.orders});
      if(method==='POST'){
        const newNo=orderNo(db); const pickupToken=generatePickupToken(); const subtotal=Number(body.subtotal ?? (body.items||[]).reduce((s,i)=>s+Number(i.total||i.price||0)*Number(i.qty||1),0)); const total=Number(body.total ?? Math.max(0, subtotal-Number(body.discount||0)));
        const normalizedItems = normalizeOrderItemsFromCatalog(db, body.items || []);
        const order=compactOrderForStorage({id:uid(),orderNo:newNo,status:'received',paymentStatus:body.paymentMethod==='promptpay'?'unpaid':'pending_at_pickup',createdAt:now(),updatedAt:now(),branch:body.pickupPoint||'Bronto Station',pickupPoint:body.pickupPoint||'Bronto Station',pickupPointOther:body.pickupPointOther||'',pickupTime:body.pickupTime||'เร็วที่สุด',pickupAt:body.pickupAt||'',fulfillmentType:body.fulfillmentType||body.receiveMethod||'pickup',receiveMethod:body.receiveMethod||body.fulfillmentType||'pickup',deliveryAddress:body.deliveryAddress||'',deliveryContact:body.deliveryContact||'',paymentMode:body.paymentMode||'single',paymentMethod:body.paymentMethod||'promptpay',paymentMethodLabel:body.paymentMethodLabel||'',paymentSplits:Array.isArray(body.paymentSplits)?body.paymentSplits:[],couponCustomer:body.couponCustomer||null,paymentRequirement:body.paymentRequirement||'',customerName:body.customerName||'LINE Customer',customerPhone:body.customerPhone||'',lineUserId:body.lineUserId||'',items:normalizedItems,subtotal,discount:Number(body.discount||0),discountCode:body.discountCode||'',total,note:body.orderNote||body.note||'',member:body.member||null,employeeName:body.employeeName||'',employeeDepartment:body.employeeDepartment||'',pickupToken,pickupBarcodeValue:makePickupBarcodeValue(newNo,pickupToken),trackingToken:pickupToken,statusHistory:[{status:'received',label:'รับออเดอร์',at:now(),by:'system',note:'order_created'}],pickupConfirmedAt:'',pickupConfirmedBy:null,slipDataUrl:body.slipDataUrl||''});
        ensureOrderTracking(order); syncItemStatuses(order,'received'); db.orders.unshift(order); queueOrderPrintIfEnabled(db,order); writeDb(db); const linePush=await pushOrderAndMark(order,'รับออเดอร์'); writeDb(db); return send(res,200,{order,linePush});
      }
    }
    if(p==='/api/v1/orders/status-board' && method==='GET'){ const statuses=(url.searchParams.get('statuses')||'received,making,ready,completed').split(',').map(canonicalStatus); const orders=db.orders.map(o=>({...o,status:canonicalStatus(o.status),latestGps:latestGpsForOrder(db,o.orderNo)||o.latestGps||null})).filter(o=>statuses.includes(o.status)).slice(0,Number(url.searchParams.get('limit')||100)); return send(res,200,{statuses,orders,counts:Object.fromEntries(statuses.map(s=>[s,orders.filter(o=>o.status===s).length]))}); }
    if(p==='/api/v1/gps/live-board' && method==='GET'){ const orders=db.orders.map(o=>({...o,status:canonicalStatus(o.status),latestGps:latestGpsForOrder(db,o.orderNo)||o.latestGps||null})).filter(o=>o.liveTracking?.enabled||o.latestGps).slice(0,Number(url.searchParams.get('limit')||100)); return send(res,200,{ok:true,orders,count:orders.length}); }
    let tr=match(p,'/api/v1/orders/track/:orderNo');
    if(tr && method==='GET'){ const order=db.orders.find(o=>o.orderNo===tr.orderNo||o.id===tr.orderNo); if(!order)return send(res,404,{error:'Order not found'}); ensureOrderTracking(order); const latest=latestGpsForOrder(db,order.orderNo)||order.latestGps||null; return send(res,200,{order:{...order,status:canonicalStatus(order.status),statusLabel:statusLabel(order.status),statusDescription:statusDesc(order.status),latestGps:latest,liveTracking:order.liveTracking||{enabled:false},gpsHistory:gpsHistoryForOrder(db,order.orderNo, url.searchParams.get('gpsLimit')||50),trackingSteps:TRACKING_STATUSES.map(s=>({status:s,label:statusLabel(s),desc:statusDesc(s)}))}}); }

    let ob=match(p,'/api/v1/orders/:orderNo/barcode');
    if(ob && method==='GET'){ const order=db.orders.find(o=>o.orderNo===ob.orderNo||o.id===ob.orderNo); if(!order)return send(res,404,{error:'Order not found'}); return send(res,200,{orderNo:order.orderNo,status:order.status,pickupPoint:order.pickupPoint,pickupTime:order.pickupTime,fulfillmentType:order.fulfillmentType||'pickup',deliveryAddress:order.deliveryAddress||'',paymentMethod:order.paymentMethod||'promptpay',paymentMode:order.paymentMode||'single',paymentSplits:order.paymentSplits||[],couponCustomer:order.couponCustomer||null,pickupToken:order.pickupToken,barcodeValue:order.pickupBarcodeValue,confirmed:Boolean(order.pickupConfirmedAt),pickupConfirmedAt:order.pickupConfirmedAt||''}); }
    let oslip=match(p,'/api/v1/orders/:orderNo/slip');
    if(oslip && method==='POST'){ const order=db.orders.find(o=>o.orderNo===oslip.orderNo||o.id===oslip.orderNo); if(!order)return send(res,404,{error:'Order not found'}); order.slipDataUrl=compactSlipImage(body.slipDataUrl||order.slipDataUrl||''); order.slipImageTooLarge = Boolean(body.slipDataUrl && !order.slipDataUrl); order.status='received'; order.paymentStatus='pending_review'; order.acceptedToKitchenAt=order.acceptedToKitchenAt||now(); order.updatedAt=now(); addStatusHistory(order,'received','system','slip_uploaded'); syncItemStatuses(order,'received'); queueOrderPrintIfEnabled(db,order); writeDb(db); return send(res,200,{order,linePush:{ok:true,skipped:true}}); }
    if(p==='/api/v1/orders/confirm-pickup' && method==='POST'){ const parsed=parsePickupBarcode(body.barcodeValue||body.code||body.pickupToken||''); const orderNo=body.orderNo||parsed.orderNo||''; const token=parsed.pickupToken||body.pickupToken||body.token||''; const order=db.orders.find(o=>(orderNo&&(o.orderNo===orderNo||o.id===orderNo))||(token&&o.pickupToken===token)); if(!order)return send(res,404,{confirmed:false,error:'Order not found'}); if(token && order.pickupToken && token!==order.pickupToken)return send(res,403,{confirmed:false,error:'Barcode / pickup token ไม่ถูกต้อง'}); order.status='completed'; order.pickupConfirmedAt=order.pickupConfirmedAt||now(); order.completedAt=order.completedAt||now(); order.pickupConfirmedBy=body.staff||body.by||'staff'; addStatusHistory(order,'completed',order.pickupConfirmedBy,'pickup_confirmed'); syncItemStatuses(order,'completed'); db.pickupConfirmations.unshift({id:uid(),orderNo:order.orderNo,at:now(),by:order.pickupConfirmedBy}); writeDb(db); const linePush=await pushOrderAndMark(order,'สำเร็จ'); writeDb(db); return send(res,200,{confirmed:true,order,linePush}); }
    let ost=match(p,'/api/v1/orders/:id/status');
    if(ost && method==='PATCH'){ const order=db.orders.find(o=>o.id===ost.id||o.orderNo===ost.id); if(!order)return send(res,404,{error:'Order not found'}); const st=canonicalStatus(body.status||order.status); order.status=st; order.updatedAt=now(); if(st==='making')order.makingAt=order.makingAt||now(); if(st==='ready')order.readyAt=order.readyAt||now(); if(st==='completed'){order.completedAt=order.completedAt||now(); order.pickupConfirmedAt=order.pickupConfirmedAt||now();} addStatusHistory(order,st,body.by||body.actor||'staff',body.note||''); syncItemStatuses(order, st); if(body.gps) addGps(db,order,body.gps,body.by||'staff',st); writeDb(db); const linePush=await pushOrderAndMark(order,statusLabel(st)); writeDb(db); return send(res,200,{order,linePush}); }
    let on=match(p,'/api/v1/orders/:orderNo/notify-test');
    if(on && method==='POST'){ const order=db.orders.find(o=>o.id===on.orderNo||o.orderNo===on.orderNo); if(!order)return send(res,404,{error:'Order not found'}); const linePush=await pushOrderAndMark(order,'ทดสอบแจ้งเตือน LINE'); writeDb(db); return send(res,linePush.ok?200:400,{ok:linePush.ok,order,linePush,error:linePush.error}); }
    let locPost=match(p,'/api/v1/orders/:id/location');
    if(locPost){ const order=db.orders.find(o=>o.id===locPost.id||o.orderNo===locPost.id); if(!order)return send(res,404,{error:'Order not found'}); if(method==='POST'){ const loc=addGps(db,order,body,body.by||body.staff||'staff',order.status); writeDb(db); return send(res,200,{ok:true,location:loc,order}); } if(method==='GET'){ const h=gpsHistoryForOrder(db,order.orderNo,url.searchParams.get('limit')||50); return send(res,200,{orderNo:order.orderNo,latest:h[0]||null,locations:h}); } }
    let live=match(p,'/api/v1/orders/:id/live-tracking/start');
    if(live && method==='POST'){ const order=db.orders.find(o=>o.id===live.id||o.orderNo===live.id); if(!order)return send(res,404,{error:'Order not found'}); updateOrderLiveTracking(order,{enabled:true,startedAt:order.liveTracking?.startedAt||now(),stoppedAt:'',lastAt:now(),by:body.by||body.staff||'staff',intervalSec:Math.max(5,Number(body.intervalSec||10))}); order.updatedAt=now(); writeDb(db); return send(res,200,{ok:true,orderNo:order.orderNo,liveTracking:order.liveTracking,order}); }
    live=match(p,'/api/v1/orders/:id/live-tracking/stop');
    if(live && method==='POST'){ const order=db.orders.find(o=>o.id===live.id||o.orderNo===live.id); if(!order)return send(res,404,{error:'Order not found'}); updateOrderLiveTracking(order,{enabled:false,stoppedAt:now(),lastAt:now(),by:body.by||body.staff||order.liveTracking?.by||'staff'}); order.updatedAt=now(); writeDb(db); return send(res,200,{ok:true,orderNo:order.orderNo,liveTracking:order.liveTracking,order}); }
    live=match(p,'/api/v1/orders/:id/live-tracking');
    if(live && method==='GET'){ const order=db.orders.find(o=>o.id===live.id||o.orderNo===live.id); if(!order)return send(res,404,{error:'Order not found'}); const latest=latestGpsForOrder(db,order.orderNo)||order.latestGps||null; const history=gpsHistoryForOrder(db,order.orderNo,url.searchParams.get('limit')||100); return send(res,200,{ok:true,orderNo:order.orderNo,status:canonicalStatus(order.status),liveTracking:order.liveTracking||{enabled:false},latest,history,order:{...order,latestGps:latest}}); }
    let og=match(p,'/api/v1/orders/:orderNo');
    if(og && method==='GET'){ const order=db.orders.find(o=>o.orderNo===og.orderNo||o.id===og.orderNo); if(!order)return send(res,404,{error:'Order not found'}); return send(res,200,{order}); }

    if(p==='/api/v1/print/jobs' && method==='GET'){ const status=url.searchParams.get('status')||'queued'; const limit=Math.min(Number(url.searchParams.get('limit')||10),50); const jobs=db.printQueue.filter(j=>!status||j.status===status).slice(0,limit).map(j=>({...j,order:db.orders.find(o=>o.id===j.orderId||o.orderNo===j.orderNo)||j.orderSnapshot})); return send(res,200,{jobs,settings:mergeSettings(db.settings).printAgent}); }
    let pj=match(p,'/api/v1/print/jobs/:id');
    if(pj && method==='PATCH'){ const job=db.printQueue.find(j=>j.id===pj.id); if(!job)return send(res,404,{error:'Print job not found'}); job.status=body.status||job.status; job.error=body.error||''; job.updatedAt=now(); if(job.status==='printed')job.printedAt=now(); if(job.status==='failed')job.tries=Number(job.tries||0)+1; writeDb(db); return send(res,200,{job}); }
    let pr=match(p,'/api/v1/print/requeue/:orderId');
    if(pr && method==='POST'){ const order=db.orders.find(o=>o.id===pr.orderId||o.orderNo===pr.orderId); if(!order)return send(res,404,{error:'Order not found'}); const job=buildPrintJob(order); db.printQueue.unshift(job); writeDb(db); return send(res,200,{job}); }
    if(p==='/api/v1/print/test' && method==='POST'){ const order={id:uid(),orderNo:'TEST-'+Date.now(),status:'received',createdAt:now(),pickupPoint:'Bronto Station',pickupTime:'เร็วที่สุด',customerName:'Test',items:[{nameTh:'ทดสอบระบบปริ้น',qty:1,total:1}],total:1}; const job=buildPrintJob(order); db.printQueue.unshift(job); writeDb(db); return send(res,200,{ok:true,job}); }

    return notFound(res);
  }catch(err){
    console.error(err);
    return send(res,500,{error:err.message||String(err), stack:process.env.NODE_ENV==='production'?undefined:err.stack});
  }
});

function addGps(db, order, gps={}, by='staff', status=''){
  const lat=Number(gps.lat ?? gps.latitude ?? gps.gps?.lat);
  const lng=Number(gps.lng ?? gps.longitude ?? gps.gps?.lng);
  if(!Number.isFinite(lat)||!Number.isFinite(lng)) throw new Error('lat/lng required');
  const loc={id:uid(),orderId:order.id,orderNo:order.orderNo,lat,lng,accuracy:Number(gps.accuracy ?? gps.gps?.accuracy ?? 0),speed:Number(gps.speed||0),heading:Number(gps.heading||0),by,status:canonicalStatus(status||order.status),note:gps.note||'',at:now()};
  db.gpsLocations.unshift(loc); order.latestGps=loc; if(order.liveTracking?.enabled) updateOrderLiveTracking(order,{lastAt:loc.at,by}); order.updatedAt=loc.at; return loc;
}

server.listen(PORT, () => console.log(`Bronto backend V30 data-status-fix running on port ${PORT}`));
