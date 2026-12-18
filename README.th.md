# infra-toybox

[English](README.md)

ลองเล่นได้ที่ https://infra-toybox.nuttakul-sv.workers.dev (รันบน Cloudflare Workers)

สนามเด็กเล่นสำหรับออกแบบ system architecture ลากของมาวางบนจอได้เลย ทั้ง gateway, load balancer, reverse proxy, service, database, cache, queue, Docker host และ node ของ Kubernetes ต่อสายเข้าหากัน แล้วดู request วิ่งผ่านแต่ละจุดจริงๆ

ทำมาเพื่อตอบคำถามที่ปกติในห้องประชุมได้แต่เดากัน

- หลังบ้านเป็น NestJS ถ้าเขียนใหม่ด้วย Go เครื่องเท่าเดิมจะรับ traffic ได้เพิ่มอีกเท่าไหร่
- ให้ pod ไป 4 vCPU แล้ว ทำไมไม่เร็วขึ้นเลย
- scale ไป 50 pod แล้ว database เริ่มปฏิเสธ connection เพราะอะไร
- ใช้ Postgres หรือ MongoDB ดี เพิ่ม read replica หรือเพิ่ม RAM คุ้มกว่ากัน
- จะ deploy แบบ rolling, blue-green หรือ canary แล้วถ้าเวอร์ชันใหม่พังจะเกิดอะไรขึ้น
- latency เฉลี่ย 20 ms แต่ทำไม p99 ถึง 400 ms
- pod JVM ให้ RAM ไป 1 GiB ทำไมข้อมูลแค่ 300 MiB ก็ตายด้วย `OutOfMemoryError`

![หน้าจอ infra-toybox](docs/screenshot.png)

## ทำอะไรได้บ้าง

- มีของให้หยิบราว 45 ชิ้น ตั้งแต่ client, CDN, WAF, API gateway, Nginx, HAProxy, Envoy, Traefik, Ingress ไปจนถึง service 15 runtime (Go, Rust, NestJS, Express, Bun/Elysia, Spring Boot ทั้งแบบ Tomcat และ virtual threads, .NET, FastAPI, Django, Laravel แบบ php-fpm และ Octane, Rails, Next.js SSR) รวมทั้ง Postgres, MySQL, MongoDB, Cassandra, DynamoDB, Elasticsearch, Redis, Memcached, Kafka, RabbitMQ, SQS, NATS และ API ภายนอก
- เอา service ไปวางใน Docker host หรือ K8s node ได้ ของที่อยู่เครื่องเดียวกันจะแย่ง CPU กับ RAM กันจริง และกล่องจะบอกว่าเครื่องเริ่มไม่พอเมื่อไหร่
- ทุกชิ้นบอก load, latency และอารมณ์ (😊 → 🥵 → 🔥 → 💀) พร้อมบอกว่าอะไรเป็นตัวจำกัด เช่น CPU, thread, DB pool, `max_connections`, memory หรือ rate limit
- ดูไส้ในของแต่ละ runtime ได้ ทุก service บอกว่าใช้ GC ตัวไหน ตั้งขนาดไว้เท่าไหร่ heap ที่ใช้จริงเทียบกับเพดาน GC กิน CPU ไปกี่เปอร์เซ็นต์ หยุดโลกบ่อยแค่ไหนนานเท่าไหร่ มี thread วิ่งพร้อมกันกี่ตัวเทียบกับ CPU limit โดน CFS throttle กี่เปอร์เซ็นต์ และ pod ใหม่ยัง JIT warm-up ไม่เสร็จกี่ตัว ปุ่มปรับก็เป็นของจริง เช่น `GOGC`, `GOMEMLIMIT`, `-XX:MaxRAMPercentage`, เลือก GC ของ JVM (G1, ZGC, Parallel หรือปล่อยให้ JVM เลือกเอง), `--max-old-space-size`, `UV_THREADPOOL_SIZE`, `.Result`/`.Wait()` ใน .NET และ `synchronized` ครอบ I/O กับ virtual threads
![template Runtime traps: libuv pool ทำให้ login ที่ใช้ bcrypt รับได้แค่ 31 rps ทั้งที่มี 8 vCPU และ request ที่ p99 เสียเวลาส่วนใหญ่ไปกับ SerialGC pause](docs/runtime-traps.png)

- ดู tail latency ไม่ใช่แค่ค่าเฉลี่ย ระบบจะจำลอง request ทีละตัวหลายพันตัว แต่ละตัวสุ่มเวลาทำงาน เวลารอคิว GC pause การโดน throttle retry และ timeout ของตัวเอง ออกมาเป็น p50/p90/p99/p99.9, histogram และ waterfall ของ request ปกติ, request ที่ p99 และตัวที่ช้าที่สุด ว่าเวลาหายไปตรงไหน
- วางของไว้คนละ availability zone หรือคนละ region ได้ เรียกข้าม AZ จะช้าขึ้นราว 1 ms ต่อรอบ ข้าม region จะเสีย RTT ของ region นั้น
- ปุ่ม "How much can it take?" จะเร่ง traffic ขึ้นไปเรื่อยๆ จน error เพิ่มเกิน 1% หรือ latency เกิน 1 วินาที (หรือช้าลงเท่าตัว ถ้าระบบช้าอยู่แล้วตั้งแต่ไม่มีโหลด เช่นเรียก LLM) แล้วบอกว่ารับได้กี่ rps ควรวางแผนไว้ที่เท่าไหร่ มี request ค้างอยู่พร้อมกันกี่ตัว และอะไรพังก่อน ใต้ผลลัพธ์จะลองอัพสเปคส่วนที่ตันอยู่ให้ดู (เพิ่ม pod, เพิ่ม vCPU, เพิ่ม read replica, ขยาย pool) ว่าอันไหนช่วยได้จริง ได้เพิ่มเป็นกี่ rps แล้วอะไรจะพังต่อ กด Apply ได้เลย
- แปะโค้ด handler ลงไปได้ (TS/JS, Go, Python, Java, PHP, Ruby, C#, Rust) ระบบจะนับจำนวน query, cache, HTTP call จับ N+1, bcrypt (พร้อมค่า cost), การรอ Task แบบ blocking ใน C#, `synchronized` ครอบ I/O ใน Java, sync I/O, regex ที่เสี่ยง ReDoS แล้วเอาตัวเลขไปใส่ให้ service นั้นเลย
- ลองทำลายระบบเล่นได้ ฆ่า pod, ฆ่า node, ฆ่าทั้ง zone, ปล่อย traffic spike หรือ flash sale, เปิด retry ให้เกิด retry storm, เปิด HPA แล้วดู pod ใหม่ค่อยๆ ขึ้น
- จำลองการ deploy เวอร์ชันใหม่ได้ 4 แบบ จะให้เวอร์ชันใหม่มีบั๊กด้วยก็ได้ จะเห็น downtime, capacity ที่หายไประหว่าง rollout และ canary ที่ rollback ให้เอง
- แชร์ดีไซน์เป็นลิงก์ได้ (ต้องมี Postgres) หรือ export/import เป็น JSON งานจะ autosave ไว้ใน browser

มี template ให้เริ่ม 12 แบบ เช่น monolith บน Docker, microservices บน Kubernetes, NestJS เทียบ Go, event-driven ด้วย Kafka, แอป LLM, zone ล่ม, retry storm, N+1, กับดักของ runtime 4 แบบวางเทียบกัน และ tail latency ของ search ที่ยิงไป 30 shard

## เริ่มใช้

```bash
npm install
npm run dev          # http://localhost:3000
```

แค่นี้ก็ใช้ได้แล้ว database ไม่บังคับ ใช้แค่ตอนสร้างลิงก์แชร์

ถ้าจะเปิดแชร์ ให้ตั้ง `DATABASE_URL` ไปที่ Postgres database เปล่าๆ (ดูตัวอย่างใน `.env.example`) แล้วรัน migration

```bash
cp .env.example .env.local
node --env-file=.env.local scripts/migrate.mjs
```

## ส่วน DevOps & Deployment

repo นี้ตั้งใจให้เป็นตัวอย่างการ deploy Next.js แบบครบวงจรที่อ่านตามได้

- `Dockerfile` แบบ multi-stage ใช้ standalone output รันด้วย user ที่ไม่ใช่ root มี HEALTHCHECK
- `docker-compose.yml` ขึ้น Postgres แล้วรัน migrate ครั้งเดียว ผ่านแล้วค่อยเปิดแอป
- `scripts/migrate.mjs` รันไฟล์ SQL ใน `db/migrations/` ตามลำดับ ทีละ transaction และล็อกด้วย advisory lock กันสอง pod migrate พร้อมกัน
- `k8s/` มี Namespace, Job สำหรับ migrate, Deployment ที่มี probe, resource limit และ security context, Service, Ingress, HPA, PodDisruptionBudget และ kustomization
- `vite.config.ts` กับ `cloudflare.config.ts` build แอปเดียวกันด้วย [vinext](https://github.com/cloudflare/vinext) (Next.js API บน Vite) แล้ว deploy เป็น Cloudflare Worker โดยไม่ต้องแก้โค้ด ส่วน Docker image ยังใช้ standalone build ของ Next ตามเดิม
- `.github/workflows/ci.yml` ตรวจ type, รัน test, build ทั้งแบบ Next และแบบ Worker ทุก PR, build image แบบมี cache, smoke test ด้วย compose และ push ขึ้น GHCR เมื่อ merge เข้า main

```bash
docker compose up --build

cp k8s/secret.example.yaml k8s/secret.yaml   # ใส่ DATABASE_URL จริง (ไฟล์นี้ไม่ถูก commit)
kubectl apply -k k8s/
```

หรือไม่ใช้ container เลย เอาขึ้น Cloudflare:

```bash
npm run build:vinext    # ได้ Worker bundle ใน .cloudflare/
npm run start:vinext    # ลองรันในเครื่องด้วย workerd (runtime เดียวกับ Workers)
npx cf auth login       # ครั้งแรกครั้งเดียว
npm run deploy:vinext
```

ทั้งสอง build อ่าน `next.config.ts` ไฟล์เดียวกัน standalone output จะเปิดเฉพาะใน Dockerfile (`NEXT_STANDALONE=1`) ไม่งั้น vinext จะพยายามสร้าง Node server ออกมาข้างๆ Worker ด้วย

บน Workers ต่อ database ผ่าน Hyperdrive เพราะ Worker เก็บ connection pool ข้าม request แบบ pod ไม่ได้ `src/lib/db.workers.ts` จะเปิด client ใหม่ทุก query แล้วให้ Hyperdrive เป็นคนถือ pool จริงไว้ใกล้ๆ Postgres ส่วน `vite.config.ts` จะสลับมาใช้ไฟล์นี้เฉพาะตอน build ขึ้น Cloudflare วิธีตั้งค่า:

```bash
# สร้าง user ที่อ่านและเพิ่ม design ได้อย่างเดียว (รันด้วย admin หลัง migrate แล้ว)
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 \
  -c "select set_config('app.password', '<รหัสผ่านยาวๆ แบบสุ่ม>', false)" -f db/app-role.sql

# ให้เชื่อเฉพาะ CA ของ database ตัวเอง แล้วชี้ Hyperdrive ไปที่ user ของแอป
npx cf ssl mtls-certificates create --ca --name db-root --certificates="$(cat root-ca.pem)"
npx cf hyperdrive create --name infra-toybox --origin-scheme postgresql --origin-host <host> \
  --origin-database infra_toybox --origin-user infra_toybox_app --origin-password=<password> \
  --mtls-ca-certificate-id <id> --mtls-sslmode verify-full --origin-connection-limit 5
```

เอา id ของ Hyperdrive ใส่ใน `cloudflare.config.ts` แล้ว deploy ถ้าไม่ใส่ Worker ก็ยังรันได้ แค่ปุ่ม Share จะปิดไว้

Postgres ที่เดโมใช้อยู่มี database ของแอปอื่นอยู่ด้วย user ของแอปเลยถูกจำกัดจำนวน connection และตั้ง statement timeout ไว้ 5 วินาที Hyperdrive เปิด connection ได้ไม่เกิน 5 เส้น และพอตาราง designs ใหญ่ถึง `SHARE_STORAGE_MB` (ค่าเริ่มต้น 100 MB) ก็จะไม่รับเพิ่มแล้ว ระบบที่ให้ใครก็เขียนข้อมูลได้แบบไม่ต้อง login ไม่ควรมีทางทำให้แอปข้างๆ ล่มไปด้วย

เรื่อง rate limit บน Workers ต้องทำเพิ่มอีกนิด เพราะแต่ละ isolate มี memory แยกกัน ถ้าใช้ตัวนับใน memory อย่างเดียว ยิงไปโดน isolate ใหม่ๆ ก็หลบได้ `src/lib/shared-limit.workers.ts` เลยเช็กกับ Rate Limiting binding ก่อน (นาทีละ 10 ครั้งต่อคน ตั้งไว้ใน `cloudflare.config.ts`) ซึ่งทุก isolate ใน location เดียวกันใช้ตัวนับร่วมกัน IPv6 นับรวมทั้ง /64 เพราะคนคนเดียวมักถือ address ทั้งก้อน ตัวนับนี้ sync แบบ eventually consistent ถ้ายิงรัวๆ อาจหลุดไปได้อีกนิด ตรงนั้นมีเพดานพื้นที่ช่วยกันไว้อีกชั้น

จุดที่น่าสังเกตคือ probe ของ Kubernetes เรียก `/api/health?live` ไม่ได้เช็ก database เพราะตัว simulator ทำงานได้โดยไม่ต้องมี database ถ้า database สะดุดแล้ว pod ถูก restart หรือถูกถอดออกจาก Service ทั้งหมด หน้าเว็บจะล่มไปด้วยโดยไม่จำเป็น ส่วน `/api/health` แบบเต็มยังใช้กับ compose, smoke test และ monitoring

pool ของ database ตั้งไว้เล็ก (`DATABASE_POOL_MAX` ค่าเริ่มต้น 5) เพราะทุก replica เปิด pool ของตัวเอง แล้วทั้งหมดต้องแบ่ง `max_connections` ก้อนเดียวกัน ซึ่งเป็นกับดักเดียวกับที่ simulator สอนอยู่

## ตัวเลขมาจากไหน

เป็นโมเดลการไหลแบบ steady state ไม่ใช่ load test จริง traffic ไหลไปตามสาย ส่วน latency กับความสำเร็จไหลย้อนกลับ (คนเรียกต้องรอคนถูกเรียก) สองอย่างนี้ส่งผลต่อกัน เช่น database ช้าทำให้ thread กับ connection ฝั่งต้นทางถูกถือไว้นานขึ้น engine จึงคำนวณวนซ้ำจนนิ่ง

capacity ของ service คือค่าที่น้อยที่สุดของ CPU (Node, Python, Ruby, PHP ใช้ได้ 1 core ต่อ process), จำนวน thread หารด้วยเวลาที่แต่ละ request ถือไว้ (Little's law), DB pool และ memory ส่วนเวลาที่รอในคิวใช้สูตรประมาณของ Sakasegawa (M/M/c) ทั้งคิวหน้า CPU และคิวหน้า pool ทุกตัวที่ request ต้องรอ (thread, DB connection, libuv pool)

แต่ละส่วนทำงานตามที่ของจริงทำ load balancer แบบ round robin กับ least connections มองสายที่ออกไปว่าเป็นสำเนาของ backend ตัวเดียวกัน ตัวไหนตายก็ข้ามไป (least connections พยายามให้ connection ที่เปิดค้างเท่ากัน ตัวที่ช้าจึงได้งานน้อยลง) ส่วน ingress กับ API gateway route ตาม host และ path ถ้า route ไหนไม่มี pod พร้อมก็ตอบ 503 ไม่เอางานไปโยนให้ service อื่น cache อ่านแบบ cache-aside คือพอ miss แล้ว service ที่เรียกไปดึงข้อมูลเองด้วย connection pool ของตัวเอง write ใช้ได้แค่ `max_connections` ของ primary ไม่ว่าจะมี replica กี่ตัว work queue (SQS, RabbitMQ) จะลบ message ก็ต่อเมื่อ consumer ทำสำเร็จ ตัวที่พังจะกลับมาใหม่หลัง visibility timeout แล้วไปจบที่ dead-letter queue ส่วน core NATS ไม่เก็บอะไรไว้ให้ subscriber ที่ offline หรือรับไม่ทัน HPA คิด utilization เทียบกับ CPU request ของ pod pod ของ blue-green กับ canary ที่ node ไม่มีที่ลงจะค้างเป็น Pending แล้ว rollout ก็รอ ส่วน canary จะขยายจำนวน pod ตามสัดส่วน traffic ที่ได้ scheduler ของ Kubernetes วาง pod ลง node ได้ก็ต่อเมื่อ CPU และ memory request ยังพอ replica ส่วนเกิน pod ของ rollout หรือ pod ที่ HPA เพิ่ม ถ้าไม่มีที่ลงก็ค้างเป็น Pending pod ที่ได้ไม่ถึง 1 vCPU ต้องรอ CFS ทุกรอบ 100 ms (งาน 260 ms บน 0.25 vCPU ใช้เวลาราวหนึ่งวินาที) แต่ละ query ยืม connection จาก pool แล้วคืน จึงรอ connection เป็นราย query และ cache hit ไม่ต้องรอเลย consumer ของคิวตั้งเพดานอัตราได้ ทำให้ API ที่จำกัด rate ได้ backlog แทนที่จะโดน 429 ถล่ม ถ้าดีไซน์มีคิว ช่อง "รับได้แค่ไหน" จะบอกด้วยว่างานเบื้องหลังตามทันถึงกี่ rps ซึ่งอาจต่ำกว่าฝั่ง request มาก

process ที่ crash จะปฏิเสธ connection ทันที แต่เครื่องหรือ zone ที่ตายจะเงียบไปเลย คนเรียกต้องรอจนหมด timeout ของตัวเองโดยถือ thread หรือ connection ไว้ตลอด dependency ตัวเดียวที่ตายจึงลาก service ที่แทบไม่ได้ใช้มันล่มไปด้วย worker ทำงานได้พร้อมกันเท่าที่ตั้ง concurrency ไว้ (BullMQ, Celery, Sidekiq) throughput จึงเท่ากับ concurrency หารเวลาต่องาน ส่วน consumer group ของ Kafka ถือ message พร้อมกันได้ไม่เกินจำนวน partition record ของ Kafka ที่พังจะถูก retry ทั้งที่ partition รออยู่ แล้วถูกข้ามหรือส่งไป dead-letter topic connection pool นับตามที่แต่ละ runtime เปิดจริง php-fpm หรือ gunicorn sync หนึ่ง process ถือหนึ่ง connection ส่วน database/sql ของ Go ไม่มีเพดานถ้าไม่ได้ตั้ง Cassandra ไม่มี primary การเขียนเป็นแค่การต่อ log บนแต่ละ replica และเพิ่ม node ก็ได้ capacity เพิ่ม handler ของ Python ก็มีผล route แบบ def ธรรมดาวิ่งใน thread pool 40 ตัวของ Starlette ส่วน client แบบ sync อย่าง requests ใน async def จะหยุด event loop ตลอดเวลาที่รอ thread 200 ตัวของ Tomcat วิ่งพร้อมกันบนทุก core ของเครื่อง CPU limit เล็กๆ จึงโดน throttle แม้ JVM จะตั้งขนาด thread ของตัวเองตาม limit แล้ว

แต่ละ runtime มีอัตราการจอง memory ต่อ request, heap ที่มีชีวิตอยู่, native memory และโมเดล GC ของตัวเอง เช่น Go ปล่อย heap โตถึง live × (1 + GOGC/100) ก่อนเก็บรอบใหม่, JVM ใช้ heap แค่ 25% ของ container ถ้าไม่ตั้ง `MaxRAMPercentage` และถ้ามีไม่ถึง 2 CPU หรือ 1792 MiB จะเลือก SerialGC เอง, Node 24 ให้ old space ครึ่งหนึ่งของ container กับทุก worker process, .NET ใช้ Server GC กับ DATAS และเพดาน heap 75% ส่วน CPU limit คิดแบบที่ CFS ทำจริง คือ quota ต่อรอบ 100 ms รอบไหนอยากใช้ CPU เกิน quota (ซึ่งเกิดได้เมื่อมี thread วิ่งพร้อมกันมากกว่า limit) ก็โดนหยุดรอรอบถัดไป ทั้ง request ที่มาเป็นก้อนและรอบ GC มีผล pod ใหม่ของ JVM, .NET และ JS จะช้ากว่าปกติช่วงแรก (JIT warm-up) blue-green ที่สลับทีเดียวหรือ HPA ที่เพิ่ม pod จึงไปตกที่ pod เย็นๆ

ค่าสัมประสิทธิ์มาจากเอกสารและ source ของแต่ละ runtime (Go GC guide, HotSpot ergonomics, การตั้งขนาด heap ของ V8, การตั้งค่า GC ของ .NET, threshold ของ gc ใน CPython, เอกสาร CFS bandwidth ของ kernel) กับการวัดในเครื่องอีกนิดหน่อย ใช้เป็นจุดเริ่มต้น แล้ว profile service ของตัวเองจริงๆ

ตัวเลข latency เฉลี่ยมาจากโมเดลการไหล ส่วน percentile มาจากการจำลอง request ทีละตัวผ่านกราฟ (เวลาทำงานแบบ lognormal ตาม runtime, เวลารอคิว M/M/c ที่บาง request เท่านั้นต้องจ่าย, GC pause, throttle, pod ที่ยังเย็น, retry, timeout) call แบบขนานต้องรอตัวที่ช้าที่สุด หน้าเว็บที่ยิงไป 30 shard จึงมี median ใกล้กับ p99 ของ shard เดียว ผลสุ่มใช้ seed คงที่ ดีไซน์เดิมได้ percentile เดิม

โมเดลการไหลเองก็ไม่ได้ส่งต่อแค่ค่าเฉลี่ย latency ของแต่ละส่วนเก็บเป็นส่วนผสมของ exponential ไม่กี่ก้อน แต่ละก้อนบอกด้วยว่า request จบแบบสำเร็จหรือ error เช่น "90% ได้จาก cache ใน 1 ms อีก 10% รอ S3 2 วินาที" ยังเป็นสองกลุ่ม ไม่กลายเป็น "ทุกคนรอ 200 ms" call ต่อกัน, retry (ที่กินเวลาก่อน deadline ของคนเรียก), ตัวที่ช้าที่สุดใน N call แบบขนาน (P(max ≤ t) = F(t)^N), cache hit และ timeout คำนวณบนส่วนผสมนี้ ผลที่ได้ตรงกับการจำลองทีละ request ภายในหนึ่งสองเปอร์เซ็นต์ บางวงที่ส่งผลย้อนกันจะแก้สมการตรงๆ แทนการวนรอ เช่น connection pool กับ database ข้างหลัง (pool ดันได้เท่าที่ database ตอบทัน) และการแบ่ง CPU บนเครื่องที่แน่น (แบ่งแบบ max-min ตาม weight แบบที่ CFS ทำ)

ค่าตั้งต้นเป็นค่าประมาณแบบระวังไว้ก่อนสำหรับ JSON endpoint เล็กๆ บน cloud vCPU ไม่ใช่ตัวเลข benchmark ให้ใช้ผลลัพธ์เพื่อดูว่า "อะไรพังก่อน และพังราวๆ ตอนไหน" แล้วค่อยปรับตัวเลขให้ตรงกับที่วัดได้จริง ทุกช่องแก้ได้

## License

MIT
