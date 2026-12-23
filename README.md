# Globish Sales Desk (B2B Catalog + ขอเอกสาร)

ขอเอกสาร QT / INV สำหรับทุกกลุ่มลูกค้า (B2B, B2E, B2S, Others) และ B2B Standard Catalog (คำนวณราคา, Key H.S.)

## ข้อมูลอยู่ที่ไหน (Google Sheet หรือ Neon)

- ปัจจุบัน production เก็บข้อมูลใน Google Sheet "Revenue Hub" (`HUB_SHEET_ID`) ตั้งแต่ 14/12/2026 ใช้ไฟล์ `1UAFkqbqxMcWw4dT-…` (ไฟล์เดิม `1t_nm…` อ่านผ่าน API ไม่ได้ เลิกใช้แล้ว)
- โหมดฐานข้อมูล `HUB_MODE=pg` (Neon Postgres, `DATABASE_URL` มาจาก integration ใน Vercel): ทุก call ใน `lib/hub.js` ทำงานเหมือนเดิมแต่อ่าน/เขียน Postgres (`lib/db.js`, `lib/hubpg.js`) เลขแถวตรงกับชีต
  - ชีตเป็นสำเนาสำรอง แอปเขียนตามให้ในเบื้องหลัง (`HUB_SHADOW=off` = ไม่เขียน ใช้กับ Preview และเทสต์) แท็บที่เขียนตามไม่สำเร็จจะถูกซ่อมทั้งแท็บโดย cron วันละครั้ง หรือปุ่ม "🔧 ซ่อมสำเนาในชีต" (admin) บนแผงสุขภาพข้อมูลหน้าแรก
  - แท็บตั้งค่าที่ฝ่ายบัญชีแก้ในชีต (Products, Components, Lists, DescTemplates) ดึงเข้าแอปด้วยปุ่ม "⬇ ดึงค่าตั้งค่าจากชีต" (admin + บัญชี) หรือ cron วันละครั้ง ถ้าแท็บในชีตหายไปเกินครึ่งจะไม่ดึง
  - ย้ายครั้งเดียว: `PATCH /api/users { action: 'db_import' }` (เฉพาะ `OWNER_EMAILS`, ขณะแอปยังเป็นโหมดชีต, ไม่ทับข้อมูลถ้าไม่ส่ง force) แล้วตั้ง `HUB_MODE=pg` และ redeploy; ดูจำนวนแถวด้วย `db_status`
  - ทดสอบในเครื่องบน Postgres: `test/e2e/start-pg.sh` (PGlite) แล้วรันชุดเดิมด้วย `E2E_DB=pg node test/e2e/api.cjs` เริ่ม server ใหม่ก่อนทุกชุด (`for t in api ui dealtype dealtype-after crawl fuzz; do test/e2e/start-pg.sh && E2E_DB=pg node test/e2e/$t.cjs; done`) เพราะ api แก้ข้อมูล seed ที่ ui ใช้

Vercel แผน Hobby ให้ deploy ได้ไม่เกิน 12 serverless functions (ไฟล์ใน `api/`): ฟีเจอร์ใหม่ให้เพิ่มเป็น `?view=` หรือ `action` ในไฟล์เดิม ไม่เพิ่มไฟล์ใหม่ใน `api/`

## หน้า

- `/` เมนูหลังเข้าสู่ระบบ: "ขอเอกสาร" หรือ "B2B Catalog" (ทีมที่ไม่ใช้ Catalog เช่น telesales B2E ไม่ต้องเข้า Catalog)
- `/request` ขอเอกสาร: แท็บ ขอ QT / ขอ INV / คำขอของฉัน
- `/catalog` B2B Standard Catalog: คำนวณราคาแล้ว "เพิ่มเข้าคำขอ" (ตะกร้าเก็บใน browser แชร์กับ `/request`)
- `/ar` ตามหนี้ (ฝ่ายบัญชี): แต่ละ INV แสดงประเภทดีล เหตุผล และ INV ก่อนหน้า (อ่านอย่างเดียว) การ์ด / ตัวกรอง "Tax ID ว่าง / ไม่ตรง PEAK" รวมใบที่ยังคำนวณประเภทดีลไม่ได้: แก้เลขภาษีใน PEAK แล้วกด ↻ อัปเดตจาก PEAK
  - ใบที่ไม่มี Tax ID (รวม peak-auto / import) ใช้รหัสผู้ติดต่อ PEAK เป็นตัวระบุลูกค้าแทน และติดธง `taxIdMissing` ทุกใบ; export `view=revenue` มี dealType, dealTypeBasis, priorIvNo, priorIssueDate, dealKey, taxId, peakIvId, preVat ทุกแถว พร้อมผลแบบราย INV (`invoiceDealType`) และ `notes` อธิบายเมื่อผลรายดีลกับราย INV ต่างกัน

ทุกหน้าต้องเข้าสู่ระบบด้วย Google บัญชี @globish.co.th (`middleware.js` + `/api/auth/*`) สิทธิ์: ทุกคนที่เข้าสู่ระบบถูกบันทึกในแท็บ `Users` และเริ่มเป็น Sales ผู้ดูแลสิทธิ์ (finance@ และ chayut.j@ หรือเพิ่มใน `ADMIN_EMAILS`) เปลี่ยนเป็น Accountant / Admin ได้ที่ `/users`

## ขอ QT

- กลุ่มลูกค้ากำหนดชนิดรายการที่ใช้ได้:
  - **B2B**: แพ็กเกจจาก Catalog หรือ **Customized Package** ที่ใส่ Key H.S. จากทีม Product เอง
  - **B2E / B2S**: **Package ID ของ Whitehouse** (ตัวเลข; PEAK ใช้เลขเดียวกันเป็นรหัสบริการ) หรือรหัสบริการที่มีใน PEAK แล้ว (เช่น `B2SCAMP001`)
  - **Others**: ได้ทุกแบบ
- ราคา Catalog เป็นค่าอ้างอิง Sales ใส่ราคาจริงและส่วนลด (บาท หรือ %) ระบบบันทึกรายการที่ต่ำกว่า Tier ต่ำสุดไว้ใน "Below catalog floor"
- Key H.S. แตกเป็นบรรทัด: hero มีราคาเต็ม ส่วนเสริมราคา 0 surcharge แยกบรรทัด
- **เลขผู้เสียภาษี 13 หลัก + สาขา เป็นตัวระบุลูกค้าตัวเดียว (single source of truth) บังคับทุกกลุ่ม** (บุคคลธรรมดาใช้เลขบัตรประชาชน) รหัสลูกค้า PEAK ไม่บังคับ ใช้เทียบเท่านั้น ตรวจเลขด้วย check digit และเก็บรหัสสาขาแบบ PEAK (5 หลัก, `00000` = สำนักงานใหญ่)
- ถ้าบัญชีเปลี่ยนลูกค้าของ QT หรือ INV ใน PEAK (เช่น ลูกค้าขอเปลี่ยนจากชื่อบริษัทเป็นชื่อผู้เรียน) คำขอ QT, คำขอ INV ที่ยังไม่ได้ออก (ยกเว้นใบที่ออกในนามนิติบุคคลอื่น) และแถวในหน้าตามหนี้ จะเปลี่ยนรหัส ชื่อ เลขผู้เสียภาษี และสาขาตาม PEAK ถ้าลูกค้าใหม่ไม่มีเลข 13 หลักใน PEAK ระบบล้างเลขเดิมออกและแจ้งให้ตรวจ แถวที่ยังไม่มีรหัสลูกค้า (นำเข้าเก่า) แค่เติมรหัส ไม่เปลี่ยนเลขผู้เสียภาษี
- QT และ INV ที่บัญชีออกใน PEAK เองโดยไม่มีคำขอในระบบ (ตั้งแต่ 1 ธ.ค. 2026) เข้า Sales Desk เองเมื่ออนุมัติ: QT เป็นคำขอนำเข้า (`LEGACY-…`) เซลตาม Sales Performance ใน PEAK; INV เข้าหน้าตามหนี้ (`source` = `peak-auto`) และนับเป็นยอดที่ออกแล้วของ QT ไม่ต้องอัปโหลดรายงาน PEAK ใช้ PEAK API ประมาณ 3–5 ครั้งต่อเอกสาร
- INV ที่ void แล้วออกใหม่ใน PEAK เลขเดิม (เช่น เปลี่ยนเป็นชื่อผู้เรียน) แถวเดิมในหน้าตามหนี้กลับมาเองบนใบใหม่ ถ้าแถวเดิมยกเลิกเพราะ void ธรรมดา ยอดเท่าเดิม และ QT ไม่มีคำขอ INV ใหม่ค้างอยู่ ไม่อย่างนั้นแจ้งบัญชีให้ตรวจเอง (แถวที่มีใบอื่นแทนแล้ว แจ้งเซลให้ขอใหม่ หรือ INV ที่ระบบเพิ่มเองจาก PEAK จะไม่กลับมาเอง)
- **ประเภทดีล (B2B) คำนวณจาก PEAK ไม่ต้องเลือกเอง**: ฟอร์ม QT ของ B2B แสดงผลอ่านอย่างเดียว (New Logo / Recurring/Expansion พร้อมเหตุผล) จากประวัติ INV ของเลขภาษีนี้ใน PEAK: ไม่เคยมี INV หรือ INV ล่าสุดเก่ากว่า 2 ปี = New Logo, ภายใน 2 ปี = Recurring/Expansion; ทุกงวดของดีลเดียวกัน (QT / Opportunity) ได้ประเภทของ INV แรกของดีล เซลเห็นวันที่ INV ก่อนหน้า แต่ไม่เห็นเลข INV. กลุ่มอื่นเว้นว่างได้ ค่าเก่า "Retention" ยังอ่านได้และแสดงเป็น Recurring/Expansion; ฟอร์มใหม่ไม่มีให้เลือก แต่หน้าเก่าที่ยังเปิดค้างส่งได้ไม่ถูกปฏิเสธ
- เขียนแท็บ `Requests`, `RequestLines`, `SyncLog` ถ้า `PEAK_MODE` = `uat`/`prod` และทุกบรรทัดมีรหัสบริการ จะสร้าง QT **Draft** ใน PEAK ทันทีที่ฝ่ายบัญชีอนุมัติ (ไม่มีงานตั้งเวลา "PEAK QT sync" แล้ว ปิดเมื่อ 14/12/2026: ถ้า `PEAK_MODE` = `off` คำขอที่อนุมัติจะรอจนกว่าจะเปิด; บรรทัดที่มีโน้ตเซล / ของแถมต้องมี `ANTHROPIC_API_KEY` เพื่อเรียบเรียงคำอธิบาย ถ้าสร้างไม่สำเร็จก่อนส่งไป PEAK ฝ่ายบัญชีกด "↻ ลองสร้างอีกครั้ง"; ถ้าส่งไปแล้วไม่ได้คำตอบ คำขอเป็น qt_error ให้ตรวจใน PEAK แล้วกด "แก้แล้ว ให้ระบบสร้าง QT ใหม่". ก่อนสร้างทุกครั้งระบบค้น QT ใน PEAK ด้วยเลขคำขอ (reference) ก่อน ถ้ามีอยู่แล้วจะใช้ใบนั้น ไม่สร้างซ้ำ (ใช้ PEAK API เพิ่ม 1 ครั้งต่อ QT); QT ที่ติด qt_error แล้วบัญชีอนุมัติใน PEAK ระบบรับเป็นอนุมัติตามยอดใน PEAK)

## เชื่อมกับ B2B CRM (Phase 1)

ยังไม่เชื่อมระบบกันตรงๆ แต่คำขอเก็บ **CRM Opportunity ID** (`CRM-OPP-YYYY-NNNNN`) ไว้อ้างอิง:
บังคับสำหรับ **B2B และ B2E**, B2S ไม่มี (ซ่อนช่อง), Others ไม่บังคับ วางลิงก์หน้า Opportunity ทั้งลิงก์ได้
คำขอ INV ได้ Opportunity ID ตาม QT ไปเอง Key H.S. ใน RequestLines ตรงกับ `product_code` ของ B2B Package ใน CRM

## ขอ INV (QT 1 ใบ → INV หลายใบ)

1. เลือกคำขอ QT ในระบบ (เห็นยอด QT, ขอ INV ไปแล้ว, คงเหลือ) หรือกรอกเลข QT นอกระบบ
2. แนบหลักฐานที่ลูกค้ายอมรับครั้งเดียวต่อคำขอ: QT ที่เซ็นแล้ว, PO, อีเมลยืนยัน หรืออื่นๆ (ไฟล์หรือลิงก์ Google Drive)
3. เพิ่ม INV ได้หลายใบ แต่ละใบ: ออกในนามลูกค้าตาม QT หรือบริษัทอื่น (บริษัทลูก: ชื่อ, เลขภาษี, สาขา, ความสัมพันธ์),
   ยอดก่อน VAT, ชื่องวด, จำนวนผู้เรียน, วันที่, เครดิตเทอม, PO, ต้องส่งตัวจริงไหม (ไม่ต้อง / ต้องส่ง / ยังไม่ทราบ)
4. ถ้ารวมแล้วเกินยอด QT ต้องใส่เหตุผล ลูกค้าเก็บเครดิตกลับมากด "ขอ INV จาก QT นี้" ได้เรื่อยๆ
5. แต่ละใบเป็น 1 แถวในแท็บ `InvoiceRequests` (`INVREQ-…-1`, `-2`, คอลัมน์ Batch ID รวมคำขอเดียวกัน)
   แท็บ `Requests` คอลัมน์ Z/AA คำนวณยอดที่ขอ INV แล้วและคงเหลือ
6. **ตัวจริง**: ในหน้า "คำขอของฉัน" Sales กด "ลูกค้าขอตัวจริง" (ใส่ผู้รับ/ที่อยู่) หรือ "ไม่ต้องส่ง" ได้ทีหลัง
   ฝ่ายบัญชี (op) กด "ส่งตัวจริงแล้ว" พร้อมเลขพัสดุ → `PATCH /api/invoice-requests`
7. แจ้งเตือน Google Chat (คำขอ INV ใหม่, ลูกค้าขอตัวจริง, ส่งตัวจริงแล้ว) เปิดเมื่อตั้ง `GCHAT_WEBHOOK_URL`
8. อัปโหลดไฟล์ได้เมื่อตั้ง `DOCS_FOLDER_ID` เป็นโฟลเดอร์ใน **Shared Drive** ที่ service account เป็น Content manager

## Environment variables

ดู `.env.example` ค่าลับทั้งหมดอยู่ใน Vercel เท่านั้น

- Google OAuth client ต้องมี redirect URI `https://<domain>/api/auth/callback`
- แชร์ Revenue Hub ให้ `GOOGLE_SERVICE_ACCOUNT_EMAIL` เป็น Editor
- `AUTH_SECRET` ใช้เซ็น cookie เปลี่ยนค่าแล้วทุกคนต้องเข้าสู่ระบบใหม่
- `OPERATION_PASSWORD` ไม่ใช้แล้ว ลบออกจาก Vercel ได้
- PEAK: `PEAK_CONNECT_ID` + `PEAK_PASSWORD` (PEAK ส่งให้ทางอีเมล finance@ สำหรับแอป "Globish Sales Desk"), `PEAK_USER_TOKEN` (สร้างใน PEAK → ตั้งค่า → เชื่อมต่อแอปพลิเคชันภายนอก ด้วย Application Code **ขณะล็อกอินเป็น user ของแอปเอง** เพราะสิทธิ์ของ API = สิทธิ์ของ user นั้น อย่าใช้ token ของแอป "Globish" เดิมปี 2021) แล้วตรวจด้วย `npm run peak-check -- <เลขผู้เสียภาษี>` (อ่านอย่างเดียว) ก่อนเปลี่ยน `PEAK_MODE` จาก `off`
  - `lib/peak.js` สร้างเอกสารได้เฉพาะ **Draft** (QT และ INV จาก QT) ไม่มีคำสั่งอนุมัติ / void / สร้างผู้ติดต่อ ถ้าไม่ส่ง status PEAK จะอนุมัติให้ทันที โค้ดจึงบังคับ Draft ทุกครั้ง
  - โควตา API Own-Use 1,000 รายการ/เดือน ใช้ร่วมกันทั้งบัญชี PEAK (รวมแอปเดิม) ฟอร์มค้นข้อมูลจาก PeakContacts / PEAK Services ในชีต และเรียก PEAK เฉพาะตอนสร้างเอกสาร
- `GCHAT_WEBHOOK_URL` (ไม่บังคับ) incoming webhook ของ Space ฝ่ายบัญชีใน Google Chat
- ประเภทดีล B2B / B2S (REQ v3): `DEALTYPE_SEGMENTS` (ค่าเริ่ม `B2B,B2S` ไม่ต้องตั้ง, B2C ไม่คำนวณ) กลุ่มที่คำนวณ, `DEALTYPE_LOCK_BEFORE` (YYYY-MM, ค่าเริ่มปิด) ไม่คำนวณใหม่อัตโนมัติสำหรับ INV ก่อนเดือนนั้น (ตกลงให้คำนวณใหม่ทุกเดือน จึงไม่ต้องตั้ง), `REVENUE_EXPORT_KEY` (≥ 24 ตัวอักษร) คีย์ของ HR Desk สำหรับ `GET /api/invoice-requests?view=revenue&month=YYYY-MM` (header `x-export-key`, อ่านอย่างเดียว)
  - ดึงประวัติ PEAK: `PATCH /api/users { action: 'db_peak_history', from, to, dryRun }` (เฉพาะ `OWNER_EMAILS`, ครั้งละ ≤ 31 วัน, ตั้งแต่ 2024-07-01, อ่าน PEAK อย่างเดียว แต่ใช้โควตา API: 1 ครั้งต่อ 10 เอกสาร + 1 ครั้งต่อผู้ติดต่อที่ไม่มีเลขภาษี) ตรวจด้วย `db_history_coverage`
    - **`dryRun: true` ใช้โควตา PEAK เท่ากับดึงจริง** และไม่เก็บผู้ติดต่อที่อ่านไว้ การดึงจริงหลัง dry run จึงใช้โควตาอีกรอบ จำนวนครั้งที่ใช้จริงอยู่ใน `peakCalls` และ SyncLog (รวมรอบที่ลองซ้ำและรอบที่ล้มเหลว)
    - อ่านได้ไม่เกิน 30 หน้า (300 ใบ) ต่อชนิดเอกสารต่อครั้ง ถ้าถึงเพดานจะได้ `truncated: true` และไม่บันทึกอะไร ให้แบ่งช่วงวันที่สั้นลง ถ้า PEAK ส่งเอกสารนอกช่วงวันที่มา จะหยุดด้วย error ทันที
  - คำนวณใหม่ H2: `db_dealtype_recompute { from, to, dryRun }` (เฉพาะ `OWNER_EMAILS`, dry run เป็นค่าเริ่ม, ค่าเดิมเก็บใน `dealTypeManual`)
  - ทุกคำขอที่กระทบประเภท INV ทำตามลำดับ บันทึก → SyncLog → แชต → `after()` (`lib/dealtype.js`) ขั้นสุดท้ายช้า ค้าง หรือล้ม แชตและ SyncLog ไม่หาย รอไม่เกิน 8 วินาที (`LIMIT`) เกินแล้วตอบผู้ใช้เลยและบันทึก SyncLog `dealtype / refresh_timeout` ("dealtype ค้าง") ถ้าล้มบันทึก `refresh_failed` การคำนวณรอบถัดไปทำต่อให้เอง จะเพิ่มเส้นทางใหม่ให้เรียก `after()` เป็นบรรทัดสุดท้ายก่อนตอบ และเพิ่มใน `test/e2e/after-paths.cjs`
  - `PeakHistory` เก็บในฐานข้อมูลเท่านั้น ไม่มีสำเนาใน Google Sheet และไม่ต้องสร้างแท็บ (`DB_ONLY` ใน `lib/hub.js`) เลขบัตรประชาชน (เลข 13 หลักที่ไม่ขึ้นต้นด้วย 0) ไม่ถูกเก็บ
  - `DealTypeLog` (ฐานข้อมูลเท่านั้น ไม่มีแท็บในชีต): 1 แถวต่อการเปลี่ยนประเภท 1 ครั้งของ INV (`previousDealType`, `dealType`, `dealTypeChangedAt` เวลาไทย, `reason` เช่น `cn:<peakCnId>` / `void:<peakIvId>` / `first-compute`, `trigger`) คำนวณซ้ำแล้วค่าเท่าเดิมไม่เพิ่มแถว export `view=revenue` แสดง INV ของเดือนนั้นที่เปลี่ยนประเภทหลังสิ้นเดือนใน `typeChanges` และผลต่อ KPI ใน `totals.movedAfterMonthEnd`
  - ก่อนใช้กับชีตจริง ต้องเพิ่มหัวคอลัมน์ Invoices BC–BJ ตาม `lib/headers.js`

## ทดสอบในเครื่อง

```
npm install
npm test
AUTH_SECRET=$(openssl rand -hex 32) HUB_MODE=mock node test/dev-server.mjs 3939
```
