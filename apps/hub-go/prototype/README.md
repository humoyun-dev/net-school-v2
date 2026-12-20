# B01 sinovida WSS egasini tekshirish

Ikkala Go jarayoniga bir xil, migratsiyalar qo‘llangan alohida sinov bazasini bering. Shlyuzlarni ishga tushirishdan oldin shu bazaga [message-notify.sql](message-notify.sql) faylini bir marta qo‘llang. TLS va `HUB_MESSAGE_PROTOTYPE` sozlamalari [hub yo‘riqnomasida](../README.md).

Har shlyuz bitta PostgreSQL nazorat ulanishida sessiya darajasidagi qulfni ushlaydi. `ns_message_sessions` jadvalida qurilma uchun ko‘pi bilan bitta qator bor. Shu kalit bilan ikkinchi WSS ulanishi birinchi egasi tirik bo‘lsa `409` oladi. PostgreSQL nazorat ulanishi uzilganini ko‘rib qulfni bo‘shatgach, boshqa shlyuz darhol egalikni olishi mumkin. Qator avvalgi egadan qolgan bo‘lsa ham muddat kutish shart emas. Enrollment kaliti almashganda yangi kalit bilan imzolangan ulanish ham yangi sessiya oladi. Eski sessiyaning yopilishi yangi qatorni o‘chira olmaydi.

Quyidagi parametrli so‘rovda `$1` sinov qurilmasining UUID qiymati. Natija shu qurilmaga egalik qilayotgan shlyuzning nazorat ulanishini ko‘rsatadi. Bu PID orqali sinovda faqat nazorat ulanishini uzib, Go jarayoni ishlayotganda ham egalik almashishini tekshirish mumkin.

```sql
SELECT a.pid, s.gateway_id
FROM ns_message_sessions s
JOIN pg_stat_activity a
  ON a.application_name = 'netschool-b01-control:' || s.gateway_id::text
 AND a.datname = current_database()
 AND a.backend_type = 'client backend'
WHERE s.device_id = $1::uuid;
```

Yetkazish tranzaksiyasi `sent` holati va hodisani saqlagach, shlyuz kadrni yozish oldidan aynan o‘sha matn, buyruq, muddat, nishon, sessiya, enrollment, faol dars va a’zolikni yana tekshiradi. Yozuv tugaguncha tegishli qatorlar qulflanadi. Avval yakunlangan bekor qilish kadrni to‘sadi. Mijoz kadrni olib, tasdiq yuborishdan oldin uzilsa, qayta ulanishda ayni buyruq ID si yana kelishi mumkin.

`TEST_DATABASE_URL` ni baza yaratish huquqi bor mahalliy PostgreSQL 17 sinov nusxasiga yo‘naltiring. `apps/hub-go` katalogida quyidagi sinov alohida baza yaratib, migratsiyalarni qo‘llaydi va yakunda bazani olib tashlaydi.

```sh
go test -race -count=1 -run 'TestMessageOwnership|TestTakeMessage' ./receipts
```

Ikki haqiqiy jarayon bilan tekshirish uchun fixture’dagi `hub.startGateway()` ikkinchi shlyuzni ochadi. `go.kill()` tanlangan jarayonni to‘xtatadi. Sinov qolgan shlyuzda qayta ulanishni, tasdiqsiz xabarni va ikki xil xonaga yetkazishni tekshiradi. [Ikki shlyuz WSS sinovi](../../api/test/migration/go-two-gateways.e2e.ts)
