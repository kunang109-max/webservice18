# Bronto Backend V30 Data + Status Fix

เวอร์ชันนี้แก้ปัญหา Render หา `express` ไม่เจอ โดยตัด dependency ภายนอกทั้งหมดออก

## จุดเด่น

- ไม่ต้องใช้ `npm install`
- ไม่มี express/cors/dotenv
- ใช้ Node.js native HTTP server
- รองรับ API หลักเดิม
- รองรับ Backup / Import
- รองรับ Live GPS Tracking
- รองรับ LINE Push ผ่าน native fetch

## Render Settings

```text
Runtime: Node
Build Command: echo no build
Start Command: npm start
Root Directory: เว้นว่าง
```

## เช็กหลัง Deploy

```text
/api/v1/deploy-check
/api/v1/health
/api/v1/gps/live-board
```


# V30 Data + Status Fix

เพิ่มจาก V29:
- ลดขนาดข้อมูลรูปภาพ base64 ไม่ให้ `db.json` ใหญ่เกินไป
- ไม่เก็บรูปสินค้าใน `order.items` และ `printQueue.orderSnapshot`
- จำกัดรูปสินค้า/หมวดหมู่ด้วย `MAX_IMAGE_DATA_URL_LENGTH`
- จำกัดรูปสลิปด้วย `MAX_SLIP_DATA_URL_LENGTH`
- สถานะสินค้าในออเดอร์ตรงกับสถานะออเดอร์:
  `รับออเดอร์ > กำลังทำ > พร้อมรับ > สำเร็จ`
- ตอนสร้างออเดอร์ backend จะเทียบ `productId/name` กับ catalog เพื่อให้ชื่อสินค้า หมวดหมู่ และ option ตรงกับสินค้าที่สั่ง

## Render settings

```text
Runtime: Node
Build Command: echo no build
Start Command: npm start
Root Directory: เว้นว่าง
```

## ENV เพิ่มได้

```env
MAX_IMAGE_DATA_URL_LENGTH=120000
MAX_SLIP_DATA_URL_LENGTH=450000
STORE_PRODUCT_IMAGES=true
STORE_SLIP_IMAGES=true
```

ถ้าอยากไม่เก็บรูปสินค้าใน backend เลย:

```env
STORE_PRODUCT_IMAGES=false
```

# V31 Tracking QR Link Fix

แก้:
- LINE Flex message มีปุ่ม ดูสถานะ + QR รับสินค้า
- ensureOrderTracking สร้าง trackingUrl และ pickupUrl ใหม่ทุกครั้งจาก ENV ล่าสุด
- สร้าง pickupBarcodeValue ให้ครบ
- parse barcode รองรับ BRONTO|BRT-007|TOKEN และ BRONTO|PICKUP|BRT-007|TOKEN
- confirm-pickup ใช้ token ที่ parse จาก barcode ก่อน token raw

# V32 Delivery Payment Security

เพิ่ม:
- เก็บ fulfillmentType / Delivery address / paymentMethod ในออเดอร์
- Settings รองรับ payment methods: promptpay, cash, coupon
- Staff user endpoint: /api/v1/staff-users และ /api/v1/staff-login
- Latest order endpoint สำหรับ Rich Menu: /api/v1/users/:lineUserId/latest-order
- LINE Flex แสดง Pick up / Delivery และช่องทางชำระเงิน

# V33 Coupon Split Payment

เพิ่ม:
- Settings.coupons แยกจาก Discounts
- Payment setting รองรับ splitPaymentEnabled
- Order เก็บ paymentMode, paymentSplits และ couponCustomer
- LINE Flex แสดงแบ่งจ่ายหลายประเภท
