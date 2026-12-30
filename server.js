
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const TelegramBot = require("node-telegram-bot-api");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID;

if (!BOT_TOKEN) throw new Error("BOT_TOKEN is missing");

app.use(helmet());
app.use(cors({
  origin: "https://yang14114.github.io"
}));
app.use(express.json({ limit: "10kb" }));

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    "Добро пожаловать в NEXORA! 👋\n\nОбмен USDT/RUB скоро будет доступен."
  );
});

bot.on("polling_error", (error) => {
  console.log("Telegram error:", error.message);
});

// Хранилище заявок. Для постоянного хранения подключим Railway Volume.
const DATA_DIR = process.env.DATA_DIR || "./data";
const DATA_FILE = path.join(DATA_DIR, "orders.json");

fs.mkdirSync(DATA_DIR, { recursive: true });

let orders = [];
try {
  if (fs.existsSync(DATA_FILE)) {
    orders = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  }
} catch (error) {
  console.error("Не удалось загрузить заявки:", error);
}

function saveOrders() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(orders, null, 2));
}

// Проверка подлинности Telegram Mini App
function verifyTelegramData(initData) {
  if (!initData) return null;

  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash) return null;

  params.delete("hash");

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secretKey = crypto
    .createHmac("sha256", "WebAppData")
    .update(BOT_TOKEN)
    .digest();

  const calculatedHash = crypto
    .createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest("hex");

  const a = Buffer.from(receivedHash, "hex");
  const b = Buffer.from(calculatedHash, "hex");

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  const authDate = Number(params.get("auth_date"));
  if (!authDate || Date.now() / 1000 - authDate > 86400) {
    return null;
  }

  try {
    return JSON.parse(params.get("user"));
  } catch {
    return null;
  }
}

app.get("/", (req, res) => {
  res.json({ project: "NEXORA", status: "online" });
});

app.get("/api/status", (req, res) => {
  res.json({ status: "ok" });
});

// Создание заявки
app.post("/api/orders", async (req, res) => {
  try {
    const user = verifyTelegramData(req.body.initData);
    if (!user) {
      return res.status(401).json({ error: "Telegram authorization failed" });
    }

    const { direction, amount } = req.body;
    const value = Number(amount);

    if (!["buy", "sell"].includes(direction) ||
        !Number.isFinite(value) || value <= 0) {
      return res.status(400).json({ error: "Invalid order data" });
    }

    if ((direction === "buy" && (value < 100 || value > 10000000)) ||
        (direction === "sell" && (value < 10 || value > 100000))) {
      return res.status(400).json({ error: "Amount is out of range" });
    }

    const rate = direction === "buy" ? 95 : 86;
    const order = {
      id: crypto.randomUUID(),
      userId: user.id,
      username: user.username || "",
      name: user.first_name || "",
      direction,
      amount: value,
      rate,
      result: direction === "buy"
        ? Number((value / rate).toFixed(6))
        : Number((value * rate).toFixed(2)),
      status: "new",
      createdAt: new Date().toISOString()
    };

    orders.push(order);
    saveOrders();

    if (ADMIN_CHAT_ID) {
      const message =
        `🆕 Заявка NEXORA\n` +
        `Номер: ${order.id}\n` +
        `Направление: ${direction === "buy" ? "Покупка USDT" : "Продажа USDT"}\n` +
        `Сумма: ${value}\n` +
        `Расчёт: ${order.result}\n` +
        `Клиент: ${order.name} (@${order.username || "нет"})\n` +
        `Статус: Новая`;

      bot.sendMessage(ADMIN_CHAT_ID, message).catch(console.error);
    }

    res.json({ success: true, order });
  } catch (error) {
    console.error("Order error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

// Получение заявок пользователя
app.post("/api/my-orders", (req, res) => {
  const user = verifyTelegramData(req.body.initData);
  if (!user) {
    return res.status(401).json({ error: "Telegram authorization failed" });
  }

  res.json({
    orders: orders.filter(order => order.userId === user.id)
  });
});

bot.on("polling_error", (error) => {
  console.log("Telegram error:", error.message);
});

app.listen(PORT, () => {
  console.log(`NEXORA server started on port ${PORT}`);
});
