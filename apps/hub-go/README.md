# Mustaqil Go hub

Prototip HTTPS orqali `/api/v1/healthz` marshrutiga xizmat qiladi. Har bir `GET` va `HEAD` so‘rovida PostgreSQL bazasida `SELECT 1` bajariladi. Baza javob bersa HTTP 200, ulanish yoki so‘rov xatosida HTTP 503 qaytadi. `mesh` va `central` doim `disabled`. `MESHCENTRAL_URL` yoki `CENTRAL_URL` berilsa, prototip ishga tushmaydi.

Go 1.26 bilan `apps/hub-go` katalogidan ishga tushiring. Quyidagi yo‘llarni mahalliy test bazasi, sertifikat va kalitga moslang. Sertifikatning SAN maydonida `127.0.0.1` IP manzili bo‘lishi kerak.

```sh
export DATABASE_URL='host=/var/run/postgresql dbname=netschool_test user=netschool_test'
export TLS_CERT_FILE=/path/to/test-server.crt
export TLS_KEY_FILE=/path/to/test-server.key
go run ./cmd/hub
```

Standart manzil `127.0.0.1:9443`. Boshqa manzil va port uchun `HUB_ADDR` ishlatiladi. Boshqa terminalda server sertifikatini imzolagan CA bilan tekshiring.

```sh
curl --cacert /path/to/test-ca.crt -i https://127.0.0.1:9443/api/v1/healthz
```

Javobdagi `x-correlation-id` so‘rovdagi yagona, 8–64 belgili lotin harflari, raqamlar va chiziqchalardan iborat qiymatni saqlaydi. Boshqa hollarda yangi UUIDv4 qaytadi.

`HEAD` uchun holat kodi, JSON turi, `Content-Length` va kuchsiz `ETag` ayni holatdagi `GET` bilan bir xil. Javob tanasi bo‘sh. Baza sog‘lom bo‘lsa, mos `If-None-Match` bilan `304` qaytadi. Baza uzilsa, shu so‘rov ham `503` oladi.

Nest sinov hubi bilan taqqoslanganda tanasiz `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` va `TRACE` uchun `404` qaytdi. Javobdagi `error.code` qiymati `not_found`, `error.message` qiymati `Not found`, `error.correlationId` esa javob sarlavhasidagi identifikatorga teng. Go prototipi Nest’ning kiruvchi JSON tanasini tekshirish va hajmini cheklash middleware’ini qo‘llamaydi. Ulanish sarlavhalarini har bir HTTP server o‘zi boshqaradi.

Ctrl+C yoki SIGTERM yangi ulanishlarni to‘xtatadi va joriy so‘rovlar tugashini 10 soniyagacha kutadi.
