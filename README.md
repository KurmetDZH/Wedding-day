# 📸 QR Photo Gallery — Netlify

Деплой за 5 минут. Без сервера. Бесплатно.

---

## 🚀 Деплой в 3 шага

### Шаг 1 — Загрузите папку на GitHub

1. Создайте новый репозиторий на [github.com](https://github.com/new)
2. Загрузите все файлы этой папки в репозиторий  
   (или перетащите папку через интерфейс GitHub)

### Шаг 2 — Подключите к Netlify

1. Зайдите на [app.netlify.com](https://app.netlify.com)
2. Нажмите **Add new site → Import an existing project**
3. Выберите GitHub → найдите ваш репозиторий
4. Настройки сборки заполнятся автоматически из `netlify.toml`
5. Нажмите **Deploy site**

### Шаг 3 — Задайте переменные окружения

В Netlify: **Site configuration → Environment variables → Add a variable**

| Переменная | Значение | Обязательно |
|---|---|---|
| `JWT_SECRET` | Любая строка 32+ символов | ✅ |
| `ADMIN_PASS` | Пароль от /admin.html | ✅ |
| `EVENT_NAME` | Название мероприятия | — |
| `EVENT_DESCRIPTION` | Краткое описание | — |
| `PHOTOS_LIMIT` | Лимит фото (по умолч. 25) | — |

После добавления переменных — **Deploys → Trigger deploy → Deploy site**.

---

## Готово!

- **Сайт**: `https://ваш-сайт.netlify.app`
- **Админ**: `https://ваш-сайт.netlify.app/admin.html`
- **QR-код**: войдите в админку → кнопка «QR-код»

---

## Структура файлов

```
/
├── netlify.toml                 ← роутинг и настройки сборки
├── package.json                 ← зависимости
├── .env.example                 ← пример переменных окружения
├── netlify/
│   └── functions/
│       └── api.js               ← весь backend (одна функция)
└── public/
    ├── index.html               ← приложение (камера + галерея)
    └── admin.html               ← панель администратора
```

---

## Как работает

| Что | Где хранится |
|---|---|
| Фотографии (оригиналы и превью) | **Netlify Blobs** (встроено) |
| Сессии пользователей | **Netlify Blobs** |
| Индекс галереи | **Netlify Blobs** |
| Пароль администратора | Переменная окружения `ADMIN_PASS` |

Никаких внешних сервисов. Netlify Blobs включён в бесплатный план.

---

## Лимиты бесплатного плана Netlify

| Ресурс | Free tier |
|---|---|
| Bandwidth | 100 GB/мес |
| Function invocations | 125 000/мес |
| Blobs storage | 1 GB |
| Function timeout | 10 сек |

Для мероприятия на 500 человек по 25 фото — хватит с запасом.

---

## Вопросы

**Камера не работает?**  
HTTPS обязателен для Camera API. На Netlify HTTPS включён автоматически ✅

**Фото загружается медленно?**  
Netlify Functions имеют таймаут 10 секунд. Sharp успевает. Если нет — уменьшите `PHOTOS_LIMIT` или качество сжатия в `api.js`.

**Можно ли изменить домен?**  
Да: **Site configuration → Domain management**.

**Галерея не обновляется мгновенно?**  
Вместо WebSocket используется polling каждые 5 секунд — это нормально.
