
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
if (!ADMIN_CHAT_ID) throw new Error("ADMIN_CHAT_ID is missing");

app.use(helmet());
app.use(cors({
  origin: "https://yang14114.github.io"
}));
app.use(express.json({ limit: "10kb" }));

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

const DATA_DIR = process.env.DATA_DIR || "./data";
const ORDERS_FILE = path.join(DATA_DIR, "orders.json");
const REQUISITES_FILE = path.join(DATA_DIR, "requisites.json");

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadData(file, fallback) {
  try {
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    }
  } catch (error) {
    console.error("Data loading error:", error);
  }
  return fallback;
}

let orders = loadData(ORDERS_FILE, []);
let requisites = loadData(REQUISITES_FILE, {});

function saveFile(file, data) {
  const temp = file + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(data, null, 2));
  fs.renameSync(temp, file);
}

function saveOrders() {
  saveFile(ORDERS_FILE, orders);
}

function saveRequisites() {
  saveFile(REQUISITES_FILE, requisites);
}

// Telegram authorization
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

function getUser(req) {
  return verifyTelegramData(req.body?.initData);
}

function findOrder(id) {
  return orders.find(order => order.id === id);
}

const statusNames = {
  new: "Новая",
  processing: "В обработке",
  awaiting_payment: "Ожидает оплаты",
  completed: "Выполнена",
  rejected: "Отклонена"
};

function orderKeyboard(order) {
  const buttons = [];

  if (order.direction === "buy" && !order.paymentDetails) {
    buttons.push([{
      text: "💳 Отправить реквизиты",
      callback_data: `pay:${order.id}`
    }]);
  }

  buttons.push([
    {
      text: "⏳ В обработке",
      callback_data: `st:${order.id}:processing`
    },
    {
      text: "✅ Выполнена",
      callback_data: `st:${order.id}:completed`
    }
  ]);

  buttons.push([{
    text: "❌ Отклонить",
    callback_data: `st:${order.id}:rejected`
  }]);

  return { inline_keyboard: buttons };
}

function orderMessage(order) {
  const username = order.username
    ? `@${order.username}`
    : "нет";

  let message =
    `🆕 Заявка NEXORA\n` +
    `Номер: ${order.id}\n` +
    `Направление: ${order.direction === "buy" ? "Покупка USDT" : "Продажа USDT"}\n` +
    `Сумма: ${order.amount}\n` +
    `Расчёт: ${order.result}\n` +
    `Клиент: ${order.name} (${username})\n` +
    `Статус: ${statusNames[order.status] || order.status}`;

  if (order.direction === "sell") {
    const r = order.clientRequisites;

    message +=
      `\n\n📥 Реквизиты клиента\n` +
      `Тип: ${r?.type || "—"}\n` +
      `Банк: ${r?.bank || "—"}\n` +
      `Номер счёта/карты: ${r?.account || "—"}\n` +
      `Получатель: ${r?.recipient || "—"}`;
  }

  return message;
}

// Start bot
bot.onText(/\/start/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    "Добро пожаловать в NEXORA! 👋\n\nОткройте приложение через кнопку меню."
  );
});

// Admin replies to this message to send payment details
const pendingReplies = new Map();

bot.on("message", async (msg) => {
  if (String(msg.chat.id) !== String(ADMIN_CHAT_ID)) return;
  if (!msg.reply_to_message || !msg.text) return;

  const orderId = pendingReplies.get(msg.reply_to_message.message_id);
  if (!orderId) return;

  const order = findOrder(orderId);
  if (!order) {
    pendingReplies.delete(msg.reply_to_message.message_id);
    return bot.sendMessage(ADMIN_CHAT_ID, "Заявка не найдена.");
  }

  const details = msg.text.trim();

  if (details.length < 5 || details.length > 2000) {
    return bot.sendMessage(ADMIN_CHAT_ID, "Проверьте реквизиты. Длина сообщения должна быть от 5 до 2000 символов.");
  }

  order.paymentDetails = details;
  order.status = "awaiting_payment";
  order.updatedAt = new Date().toISOString();
  saveOrders();

  pendingReplies.delete(msg.reply_to_message.message_id);

  try {
    await bot.sendMessage(
      order.userId,
      `💳 Реквизиты для оплаты NEXORA\n\n` +
      `Заявка: ${order.id}\n\n` +
      `${details}\n\n` +
      `После перевода ожидайте подтверждения администратора.`
    );

    await bot.sendMessage(
      ADMIN_CHAT_ID,
      `✅ Реквизиты отправлены клиенту.\nЗаявка: ${order.id}`
    );
  } catch (error) {
    console.error("Client notification error:", error.message);
    await bot.sendMessage(
      ADMIN_CHAT_ID,
      "Не удалось написать клиенту в Telegram. Проверьте, запускал ли он бота через /start."
    );
  }
});

// Admin buttons
bot.on("callback_query", async (query) => {
  try {
    if (String(query.message?.chat.id) !== String(ADMIN_CHAT_ID)) {
      return bot.answerCallbackQuery(query.id, {
        text: "Нет доступа."
      });
    }

    const data = query.data || "";

    if (data.startsWith("pay:")) {
      const orderId = data.slice(4);
      const order = findOrder(orderId);

      if (!order || order.direction !== "buy") {
        return bot.answerCallbackQuery(query.id, {
          text: "Заявка не найдена."
        });
      }

      if (order.paymentDetails) {
        return bot.answerCallbackQuery(query.id, {
          text: "Реквизиты уже отправлены."
        });
      }

      const prompt = await bot.sendMessage(
        ADMIN_CHAT_ID,
        `Введите реквизиты для клиента.\nЗаявка: ${order.id}\n\nОтветьте на это сообщение текстом с реквизитами.`
      );

      pendingReplies.set(prompt.message_id, order.id);

      return bot.answerCallbackQuery(query.id);
    }

    if (data.startsWith("st:")) {
      const parts = data.split(":");
      const orderId = parts[1];
      const status = parts[2];

      if (!["processing", "completed", "rejected"].includes(status)) {
        return bot.answerCallbackQuery(query.id, {
          text: "Неизвестный статус."
        });
      }

      const order = findOrder(orderId);

      if (!order) {
        return bot.answerCallbackQuery(query.id, {
          text: "Заявка не найдена."
        });
      }

      order.status = status;
      order.updatedAt = new Date().toISOString();
      saveOrders();

      try {
        await bot.sendMessage(
          order.userId,
          `📋 Обновление заявки NEXORA\n\n` +
          `Номер: ${order.id}\n` +
          `Новый статус: ${statusNames[status]}`
        );
      } catch (error) {
        console.error("Status notification error:", error.message);
      }

      await bot.editMessageReplyMarkup(
        orderKeyboard(order),
        {
          chat_id: ADMIN_CHAT_ID,
          message_id: query.message.message_id
        }
      ).catch(() => {});

      return bot.answerCallbackQuery(query.id, {
        text: `Статус: ${statusNames[status]}`
      });
    }

    await bot.answerCallbackQuery(query.id);
  } catch (error) {
    console.error("Callback error:", error);
    await bot.answerCallbackQuery(query.id, {
      text: "Ошибка обработки."
    }).catch(() => {});
  }
});

// Main
app.get("/", (req, res) => {
  res.json({ project: "NEXORA", status: "online" });
});

app.get("/api/status", (req, res) => {
  res.json({ status: "ok" });
});

// Create order
app.post("/api/orders", async (req, res) => {
  try {
    const user = getUser(req);

    if (!user) {
      return res.status(401).json({
        error: "Telegram authorization failed"
      });
    }

    const { direction, amount, requisiteId } = req.body;
    const value = Number(amount);

    if (
      !["buy", "sell"].includes(direction) ||
      !Number.isFinite(value) ||
      value <= 0
    ) {
      return res.status(400).json({ error: "Invalid order data" });
    }

    if (
      (direction === "buy" && (value < 100 || value > 10000000)) ||
      (direction === "sell" && (value < 10 || value > 100000))
    ) {
      return res.status(400).json({ error: "Amount is out of range" });
    }

    let clientRequisites = null;

    if (direction === "sell") {
      const list = requisites[String(user.id)] || [];
      clientRequisites = list.find(r => r.id === requisiteId);

      if (!clientRequisites) {
        return res.status(400).json({
          error: "requisite_required",
          message: "Сначала добавьте реквизиты."
        });
      }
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
      clientRequisites,
      paymentDetails: null,
      status: "new",
      createdAt: new Date().toISOString()
    };

    orders.push(order);
    saveOrders();

    const sent = await bot.sendMessage(
      ADMIN_CHAT_ID,
      orderMessage(order),
      { reply_markup: orderKeyboard(order) }
    );

    order.adminMessageId = sent.message_id;
    saveOrders();

    res.json({ success: true, order });
  } catch (error) {
    console.error("Order error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

// User order history
app.post("/api/my-orders", (req, res) => {
  const user = getUser(req);

  if (!user) {
    return res.status(401).json({
      error: "Telegram authorization failed"
    });
  }

  res.json({
    orders: orders
      .filter(order => order.userId === user.id)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
  });
});

// Get user's requisites
app.post("/api/my-requisites", (req, res) => {
  const user = getUser(req);

  if (!user) {
    return res.status(401).json({
      error: "Telegram authorization failed"
    });
  }

  res.json({
    requisites: requisites[String(user.id)] || []
  });
});

// Add a requisite
app.post("/api/requisites", (req, res) => {
  const user = getUser(req);

  if (!user) {
    return res.status(401).json({
      error: "Telegram authorization failed"
    });
  }

  const { type, bank, account, recipient, label } = req.body;

  if (
    !["card", "account", "phone"].includes(type) ||
    typeof bank !== "string" ||
    typeof account !== "string" ||
    typeof recipient !== "string" ||
    !bank.trim() ||
    !account.trim() ||
    !recipient.trim() ||
    bank.length > 80 ||
    account.length > 100 ||
    recipient.length > 100 ||
    (label && label.length > 50)
  ) {
    return res.status(400).json({
      error: "Invalid requisite data"
    });
  }

  const userId = String(user.id);

  if (!requisites[userId]) requisites[userId] = [];

  if (requisites[userId].length >= 10) {
    return res.status(400).json({
      error: "Maximum 10 requisites"
    });
  }

  const item = {
    id: crypto.randomUUID(),
    type,
    bank: bank.trim(),
    account: account.trim(),
    recipient: recipient.trim(),
    label: (label || "").trim(),
    createdAt: new Date().toISOString()
  };

  requisites[userId].push(item);
  saveRequisites();

  res.json({ success: true, requisite: item });
});

// Delete a requisite
app.delete("/api/requisites/:id", (req, res) => {
  const user = getUser(req);

  if (!user) {
    return res.status(401).json({
      error: "Telegram authorization failed"
    });
  }

  const userId = String(user.id);
  const list = requisites[userId] || [];
  const updated = list.filter(item => item.id !== req.params.id);

  if (updated.length === list.length) {
    return res.status(404).json({ error: "Requisite not found" });
  }

  requisites[userId] = updated;
  saveRequisites();

  res.json({ success: true });
});

bot.on("polling_error", (error) => {
  console.log("Telegram error:", error.message);
});

app.listen(PORT, () => {
  console.log(`NEXORA server started on port ${PORT}`);
});
