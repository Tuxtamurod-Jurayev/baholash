# XTA-24-AU

Admin, o'qituvchi va o'quvchi uchun lokal ishlaydigan portal.

## Asosiy imkoniyatlar

- Admin login: `admin` / `admin123`
- Excel orqali user import va mavjud userlarni avtomatik yangilash
- Userni qo'lda qo'shish va guruhga biriktirish
- Topshiriq/faylni guruhga yuborish
- Kun/tun rejimi va zamonaviy SVG iconlar
- Admin statistikasi: ko'rish va yuklab olish hisobotlari
- Topshiriqlar `48` soatdan keyin avtomatik yopiladi

## Ishga tushirish

```bash
npm install
npm start
```

So'ng brauzerda `http://localhost:3000` ni oching.

## Excel import formati

Excel faylda quyidagi ustunlar bo'lsin:

- `full_name`
- `username`
- `password`
- `role` (`teacher` yoki `student`)
- `group`

Admin dashboard ichida tayyor `.xlsx` template ham bor.
