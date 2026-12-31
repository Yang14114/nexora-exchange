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
app.use(cors({ origin: "https://yang14114.github.io" }));
app.use(express.json({
  limit: "10kb",
  verify: (req, res, buffer) => { req.rawBody = Buffer.from(buffer); }
}));

const bot = new TelegramBot(BOT_TOKEN, { polling: true });

const DATA_DIR = process.env.DATA_DIR || "./data";
const ORDERS_FILE = path.join(DATA_DIR, "orders.json");
const REQUISITES_FILE = path.join(DATA_DIR, "requisites.json");
const BALANCES_FILE = path.join(DATA_DIR, "balances.json");
const LEDGER_FILE = path.join(DATA_DIR, "balance-ledger.json");
const RATES_FILE = path.join(DATA_DIR, "rates.json");
const REFERRALS_FILE = path.join(DATA_DIR, "referrals.json");
const DEPOSITS_FILE = path.join(DATA_DIR, "crypto-deposits.json");
const SUPPORT_TICKETS_FILE = path.join(DATA_DIR, "support-tickets.json");
const CRYPTO_PAY_API_TOKEN = process.env.CRYPTO_PAY_API_TOKEN;
const CRYPTO_PAY_WEBHOOK_SECRET = process.env.CRYPTO_PAY_WEBHOOK_SECRET;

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
let balances = loadData(BALANCES_FILE, {});
let ledger = loadData(LEDGER_FILE, []);
let rates = loadData(RATES_FILE, { buy: 95, sell: 86 });
let referrals = loadData(REFERRALS_FILE, { users: {} });
let deposits = loadData(DEPOSITS_FILE, []);
let supportTickets = loadData(SUPPORT_TICKETS_FILE, []);
if (!Array.isArray(supportTickets)) supportTickets = [];
if (!referrals || typeof referrals !== "object" || !referrals.users) referrals = { users: {} };
if (!Number.isFinite(Number(rates.buy)) || Number(rates.buy) <= 0) rates.buy = 95;
if (!Number.isFinite(Number(rates.sell)) || Number(rates.sell) <= 0) rates.sell = 86;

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

function saveBalances() {
  saveFile(BALANCES_FILE, balances);
}

function saveLedger() {
  saveFile(LEDGER_FILE, ledger);
}

function saveSupportTickets() {
  saveFile(SUPPORT_TICKETS_FILE, supportTickets);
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
  const now = Date.now() / 1000;

  if (!authDate || authDate > now + 60 || now - authDate > 86400) {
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

function userKey(id) {
  return String(id);
}

// Balances
function getBalance(userId) {
  const key = userKey(userId);

  if (!balances[key]) {
    balances[key] = { USDT: 0, RUB: 0 };
  }

  if (!Number.isFinite(Number(balances[key].USDT))) {
    balances[key].USDT = 0;
  }

  if (!Number.isFinite(Number(balances[key].RUB))) {
    balances[key].RUB = 0;
  }

  return balances[key];
}

function roundCurrency(currency, value) {
  return Number(
    Number(value).toFixed(currency === "USDT" ? 6 : 2)
  );
}

function changeBalance(
  userId,
  currency,
  delta,
  type,
  description,
  orderId = null
) {
  if (!["USDT", "RUB"].includes(currency)) {
    throw new Error("Invalid currency");
  }

  const balance = getBalance(userId);

  const next = roundCurrency(
    currency,
    Number(balance[currency]) + Number(delta)
  );

  if (!Number.isFinite(next) || next < -0.0000001) {
    throw new Error("Insufficient balance");
  }

  balance[currency] = Math.max(0, next);

  ledger.push({
    id: crypto.randomUUID(),
    userId: userKey(userId),
    currency,
    change: roundCurrency(currency, delta),
    balanceAfter: balance[currency],
    type,
    description,
    orderId,
    createdAt: new Date().toISOString()
  });

  saveBalances();
  saveLedger();

  return balance[currency];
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

  if (
    order.direction === "buy" &&
    !order.paymentDetails &&
    order.status !== "rejected"
  ) {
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
      `Получатель: ${r?.recipient || "—"}\n\n` +
      `USDT зарезервированы с баланса клиента.`;
  }

  return message;
}

// Start bot
const APP_URL = "https://yang14114.github.io/nexora-exchange/?v=20261231-1222";

bot.setMyCommands([
  { command: "start", description: "Открыть главное меню NEXORA" },
  { command: "app", description: "Открыть приложение" },
  { command: "help", description: "Помощь и поддержка" }
]).catch(error => console.error("Bot commands setup error:", error.message));

function mainMenuKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "🚀 Открыть NEXORA", web_app: { url: APP_URL } }],
      [{ text: "🎧 Поддержка", url: "https://t.me/Juggaoff" }]
    ]
  };
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"]/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;"
  }[char]));
}

function notificationKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "🚀 Открыть NEXORA", web_app: { url: APP_URL } }],
      [{ text: "🎧 Поддержка", url: "https://t.me/Juggaoff" }]
    ]
  };
}

bot.onText(/\/start(?:\s+(\S+))?/, (msg, match) => {
  const userId = String(msg.from?.id || msg.chat.id);
  const payload = match?.[1] || "";
  const referrerId = payload.startsWith("ref_") ? payload.slice(4) : "";
  if (referrerId && /^\d+$/.test(referrerId) && referrerId !== userId && !referrals.users[userId]) {
    referrals.users[userId] = { referrerId, createdAt: new Date().toISOString() };
    saveFile(REFERRALS_FILE, referrals);
    bot.sendMessage(referrerId, "🎉 По вашей ссылке зарегистрировался новый пользователь NEXORA.").catch(() => {});
  }

  const welcome = [
    "<b>✦ N E X O R A</b>",
    "",
    "Добро пожаловать! 👋",
    "Покупайте и продавайте USDT, следите за заявками и управляйте балансом в одном приложении.",
    "",
    "👇 <b>Выберите действие:</b>"
  ].join("\n");

  bot.sendMessage(msg.chat.id, welcome, {
    parse_mode: "HTML",
    reply_markup: mainMenuKeyboard(),
    disable_web_page_preview: true
  });
});

bot.onText(/^\/app(?:@\w+)?$/, msg => {
  bot.sendMessage(msg.chat.id, "🚀 Открывайте NEXORA — всё для обмена и управления заявками в одном месте.", {
    reply_markup: mainMenuKeyboard(),
    disable_web_page_preview: true
  });
});

bot.onText(/^\/help(?:@\w+)?$/, msg => {
  bot.sendMessage(msg.chat.id, [
    "<b>🛟 Помощь NEXORA</b>",
    "",
    "• Для обмена и просмотра баланса откройте приложение.",
    "• По вопросам заявок и переводов обратитесь в поддержку.",
    "",
    "Нажмите кнопку ниже — администратор поможет вам."
  ].join("\n"), {
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [[{ text: "🎧 Написать в поддержку", url: "https://t.me/Juggaoff" }], [{ text: "🚀 Открыть приложение", web_app: { url: APP_URL } }]]
    },
    disable_web_page_preview: true
  });
});

// Admin balance commands:
// /balance USER_ID
// /credit USER_ID USDT 10
// /debit USER_ID RUB 500

bot.onText(/^\/balance(?:@\w+)?\s+(\d+)$/, async (msg, match) => {
  if (String(msg.chat.id) !== String(ADMIN_CHAT_ID)) return;

  const b = getBalance(match[1]);
  saveBalances();

  bot.sendMessage(
    msg.chat.id,
    `Баланс ${match[1]}:\nUSDT: ${b.USDT}\nRUB: ${b.RUB}`
  );
});

async function adminBalanceCommand(msg, match, sign) {
  if (String(msg.chat.id) !== String(ADMIN_CHAT_ID)) return;

  const targetId = match[1];
  const currency = match[2].toUpperCase();
  const amount = Number(match[3]);

  if (
    !["USDT", "RUB"].includes(currency) ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    amount > 100000000
  ) {
    return bot.sendMessage(
      msg.chat.id,
      "Формат: /credit USER_ID USDT 10 или /debit USER_ID RUB 500"
    );
  }

  try {
    const delta = roundCurrency(currency, amount) * sign;

    const after = changeBalance(
      targetId,
      currency,
      delta,
      sign > 0 ? "admin_credit" : "admin_debit",
      sign > 0
        ? "Ручное пополнение администратором"
        : "Ручное списание администратором"
    );

    await bot.sendMessage(
      msg.chat.id,
      `Готово. Пользователь ${targetId}\n` +
      `${currency}: ${delta > 0 ? "+" : ""}${delta}\n` +
      `Новый баланс: ${after}`
    );

    await bot.sendMessage(
      targetId,
      `<b>💰 Баланс NEXORA обновлён</b>\n\n` +
      `${currency}: <b>${delta > 0 ? "+" : ""}${delta}</b>\n` +
      `Текущий баланс: <b>${after} ${currency}</b>`,
      { parse_mode: "HTML", reply_markup: notificationKeyboard() }
    ).catch(() => {});

  } catch (error) {
    bot.sendMessage(
      msg.chat.id,
      "Не удалось изменить баланс: недостаточно средств или ошибка данных."
    );
  }
}

bot.onText(
  /^\/credit(?:@\w+)?\s+(\d+)\s+(USDT|RUB)\s+([0-9]+(?:\.[0-9]+)?)$/i,
  (msg, match) => adminBalanceCommand(msg, match, 1)
);

bot.onText(
  /^\/debit(?:@\w+)?\s+(\d+)\s+(USDT|RUB)\s+([0-9]+(?:\.[0-9]+)?)$/i,
  (msg, match) => adminBalanceCommand(msg, match, -1)
);

// Admin replies to payment prompt
const pendingReplies = new Map();
const pendingSupportReplies = new Map();
supportTickets.filter(ticket => ticket.adminMessageId).forEach(ticket => {
  pendingSupportReplies.set(ticket.adminMessageId, { userId: String(ticket.userId), id: ticket.id });
});

bot.on("message", async msg => {
  if (String(msg.chat.id) !== String(ADMIN_CHAT_ID)) return;
  if (!msg.reply_to_message || !msg.text) return;

  const supportTicket = pendingSupportReplies.get(msg.reply_to_message.message_id);
  if (supportTicket) {
    const replyText = msg.text.trim();
    if (replyText.length < 1 || replyText.length > 3000) return bot.sendMessage(ADMIN_CHAT_ID, "Ответ должен содержать от 1 до 3000 символов.");
    try {
      await bot.sendMessage(supportTicket.userId, "💬 Ответ поддержки по обращению #" + supportTicket.id + "\n\n" + replyText);
      const ticket = supportTickets.find(item => item.id === supportTicket.id && String(item.userId) === String(supportTicket.userId));
      if (ticket) {
        ticket.replies = Array.isArray(ticket.replies) ? ticket.replies : [];
        ticket.replies.push({ text: replyText, createdAt: new Date().toISOString() });
        ticket.status = "answered";
        ticket.updatedAt = new Date().toISOString();
        saveSupportTickets();
      }
      await bot.sendMessage(ADMIN_CHAT_ID, "✅ Ответ отправлен клиенту. Тикет: " + supportTicket.id);
    } catch (error) {
      await bot.sendMessage(ADMIN_CHAT_ID, "Не удалось отправить ответ клиенту: " + error.message);
    }
    return;
  }

  const orderId = pendingReplies.get(msg.reply_to_message.message_id);
  if (!orderId) return;
  const order = findOrder(orderId);

  if (!order) {
    pendingReplies.delete(msg.reply_to_message.message_id);
    return bot.sendMessage(ADMIN_CHAT_ID, "Заявка не найдена.");
  }

  const details = msg.text.trim();

  if (details.length < 5 || details.length > 2000) {
    return bot.sendMessage(
      ADMIN_CHAT_ID,
      "Длина реквизитов должна быть от 5 до 2000 символов."
    );
  }

  order.paymentDetails = details;
  order.status = "awaiting_payment";
  order.updatedAt = new Date().toISOString();

  saveOrders();

  pendingReplies.delete(msg.reply_to_message.message_id);

  try {
    await bot.sendMessage(
      order.userId,
      `<b>💳 Реквизиты для оплаты</b>\n` +
      `<i>NEXORA • Заявка №${escapeHtml(order.id)}</i>\n\n` +
      `<code>${escapeHtml(details)}</code>\n\n` +
      `После перевода ожидайте подтверждения администратора.`,
      {
        parse_mode: "HTML",
        reply_markup: notificationKeyboard(),
        disable_web_page_preview: true
      }
    );

    await bot.sendMessage(
      ADMIN_CHAT_ID,
      `✅ Реквизиты отправлены клиенту.\nЗаявка: ${order.id}`
    );

  } catch (error) {
    console.error("Client notification error:", error.message);

    await bot.sendMessage(
      ADMIN_CHAT_ID,
      "Не удалось написать клиенту. Проверьте, запускал ли он бота через /start."
    );
  }
});

// Change order status and update balances
async function setOrderStatus(order, status, adminMessageId) {
  if (["completed", "rejected"].includes(order.status)) {
    throw new Error("Заявка уже завершена");
  }

  if (status === "completed") {
    if (order.direction === "buy") {
      // Purchase: credit USDT after admin confirmation.
      changeBalance(
        order.userId,
        "USDT",
        order.result,
        "buy_completed",
        `Начисление за покупку по заявке ${order.id}`,
        order.id
      );

    } else {
      // Sale: USDT were reserved at order creation.
      // Credit RUB after admin confirmation.
      changeBalance(
        order.userId,
        "RUB",
        order.result,
        "sell_completed",
        `Выплата за продажу по заявке ${order.id}`,
        order.id
      );
    }

    order.settledAt = new Date().toISOString();
  }

  if (
    status === "rejected" &&
    order.direction === "sell" &&
    !order.refundedAt
  ) {
    // Return reserved USDT if sale is rejected.
    changeBalance(
      order.userId,
      "USDT",
      order.amount,
      "sell_refund",
      `Возврат USDT по отклонённой заявке ${order.id}`,
      order.id
    );

    order.refundedAt = new Date().toISOString();
  }

  order.status = status;
  order.updatedAt = new Date().toISOString();

  saveOrders();

  try {
    const statusEmoji = {
      processing: "⏳",
      completed: "✅",
      rejected: "❌"
    }[status] || "📋";
    let notice =
      `<b>${statusEmoji} Заявка NEXORA обновлена</b>\n` +
      `<i>Номер: ${escapeHtml(order.id)}</i>\n\n` +
      `Статус: <b>${escapeHtml(statusNames[status] || status)}</b>`;

    if (status === "processing") {
      notice += `\n\nВаша заявка принята в обработку. Мы сообщим, когда появятся новости.`;
    } else if (status === "completed") {
      notice += order.direction === "buy"
        ? `\n\n💰 Начислено на баланс: <b>${order.result} USDT</b>`
        : `\n\n💰 Начислено на баланс: <b>${order.result} RUB</b>`;
    } else if (status === "rejected" && order.direction === "sell") {
      notice += `\n\n↩️ Возвращено на баланс: <b>${order.amount} USDT</b>`;
    } else if (status === "rejected") {
      notice += `\n\nЕсли нужна помощь, напишите в поддержку.`;
    }

    await bot.sendMessage(order.userId, notice, {
      parse_mode: "HTML",
      reply_markup: notificationKeyboard(),
      disable_web_page_preview: true
    });

  } catch (error) {
    console.error("Status notification error:", error.message);
  }

  if (adminMessageId) {
    await bot.editMessageReplyMarkup(
      orderKeyboard(order),
      {
        chat_id: ADMIN_CHAT_ID,
        message_id: adminMessageId
      }
    ).catch(() => {});
  }
}

// Admin buttons
bot.on("callback_query", async query => {
  try {
    if (
      String(query.message?.chat.id) !==
      String(ADMIN_CHAT_ID)
    ) {
      return bot.answerCallbackQuery(query.id, {
        text: "Нет доступа."
      });
    }

    const data = query.data || "";

    if (data.startsWith("pay:")) {
      const order = findOrder(data.slice(4));

      if (
        !order ||
        order.direction !== "buy" ||
        order.status === "rejected"
      ) {
        return bot.answerCallbackQuery(query.id, {
          text: "Заявка недоступна."
        });
      }

      if (order.paymentDetails) {
        return bot.answerCallbackQuery(query.id, {
          text: "Реквизиты уже отправлены."
        });
      }

      const prompt = await bot.sendMessage(
        ADMIN_CHAT_ID,
        `Введите реквизиты для клиента.\n` +
        `Заявка: ${order.id}\n\n` +
        `Ответьте на это сообщение текстом с реквизитами.`
      );

      pendingReplies.set(prompt.message_id, order.id);

      return bot.answerCallbackQuery(query.id);
    }

    if (data.startsWith("st:")) {
      const parts = data.split(":");
      const order = findOrder(parts[1]);
      const status = parts[2];

      if (
        !order ||
        !["processing", "completed", "rejected"].includes(status)
      ) {
        return bot.answerCallbackQuery(query.id, {
          text: "Заявка или статус не найдены."
        });
      }

      await setOrderStatus(
        order,
        status,
        query.message.message_id
      );

      return bot.answerCallbackQuery(query.id, {
        text: `Статус: ${statusNames[status]}`
      });
    }

    await bot.answerCallbackQuery(query.id);

  } catch (error) {
    console.error("Callback error:", error);

    await bot.answerCallbackQuery(query.id, {
      text: error.message || "Ошибка обработки."
    }).catch(() => {});
  }
});

// Main
app.get("/", (req, res) => {
  res.json({
    project: "NEXORA",
    status: "online"
  });
});

app.get("/api/status", (req, res) => {
  res.json({ status: "ok" });
});

// Public exchange rates; admin flag is based on signed Telegram initData.
app.get("/api/rates", (req, res) => {
  const user = verifyTelegramData(String(req.headers["x-telegram-init-data"] || ""));
  res.set("Cache-Control", "no-store");
  res.json({
    buy: Number(rates.buy),
    sell: Number(rates.sell),
    isAdmin: Boolean(user && String(user.id) === String(ADMIN_CHAT_ID))
  });
});

// Update exchange rates (admin only).
app.post("/api/admin/rates", (req, res) => {
  const user = getUser(req);
  if (!user || String(user.id) !== String(ADMIN_CHAT_ID)) {
    return res.status(403).json({ error: "Нет доступа к управлению курсом." });
  }
  const buy = Number(req.body.buy);
  const sell = Number(req.body.sell);
  if (
    !Number.isFinite(buy) || !Number.isFinite(sell) ||
    buy <= 0 || sell <= 0 || buy > 1000000 || sell > 1000000
  ) {
    return res.status(400).json({ error: "Укажите корректные значения курса." });
  }
  rates = {
    buy: Number(buy.toFixed(2)),
    sell: Number(sell.toFixed(2)),
    updatedAt: new Date().toISOString(),
    updatedBy: String(user.id)
  };
  saveFile(RATES_FILE, rates);
  res.set("Cache-Control", "no-store");
  res.json({ success: true, buy: rates.buy, sell: rates.sell, updatedAt: rates.updatedAt });
});

// Admin dashboard metrics
app.post("/api/admin/stats", (req, res) => {
  const user = getUser(req);
  if (!user || String(user.id) !== String(ADMIN_CHAT_ID)) return res.status(403).json({ error: "Нет доступа." });
  const completed = orders.filter(o => o.status === "completed");
  const sum = (items, key) => items.reduce((total, item) => total + Number(item[key] || 0), 0);
  res.set("Cache-Control", "no-store");
  res.json({
    totalOrders: orders.length,
    activeOrders: orders.filter(o => !["completed", "rejected"].includes(o.status)).length,
    completedOrders: completed.length,
    rejectedOrders: orders.filter(o => o.status === "rejected").length,
    uniqueClients: new Set(orders.map(o => String(o.userId))).size,
    buyVolumeRub: Number(sum(completed.filter(o => o.direction === "buy"), "amount").toFixed(2)),
    sellVolumeUsdt: Number(sum(completed.filter(o => o.direction === "sell"), "amount").toFixed(6)),
    updatedAt: new Date().toISOString()
  });
});


// Admin operational dashboard: aggregated metrics and a small, sanitized recent activity feed.
app.post("/api/admin/overview", (req, res) => {
  const user = getUser(req);
  if (!user || String(user.id) !== String(ADMIN_CHAT_ID)) {
    return res.status(403).json({ error: "Нет доступа." });
  }
  const now = new Date();
  const dayKeys = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - (6 - index));
    return date.toISOString().slice(0, 10);
  });
  const dailyOrders = dayKeys.map(key => ({
    date: key,
    label: new Date(key + "T12:00:00").toLocaleDateString("ru-RU", { weekday: "short" }).replace(".", ""),
    count: orders.filter(order => String(order.createdAt || "").slice(0, 10) === key).length
  }));

  const clientMap = new Map();
  const touchClient = (id, date) => {
    const key = String(id);
    if (!key || key === "undefined") return;
    if (!clientMap.has(key)) clientMap.set(key, {
      userId: key, name: "", username: "", orderCount: 0,
      usdt: Number(balances[key]?.USDT || 0), rub: Number(balances[key]?.RUB || 0),
      lastActivity: null, lastActivityMs: 0
    });
    const client = clientMap.get(key);
    const time = date ? new Date(date).getTime() : 0;
    if (Number.isFinite(time) && time > client.lastActivityMs) {
      client.lastActivityMs = time;
      client.lastActivity = new Date(time).toISOString();
    }
    return client;
  };
  orders.forEach(order => {
    const client = touchClient(order.userId, order.createdAt);
    client.orderCount++;
    if (order.name) client.name = String(order.name).slice(0, 60);
    if (order.username) client.username = String(order.username).slice(0, 32);
  });
  deposits.forEach(item => touchClient(item.userId, item.createdAt));
  ledger.forEach(item => touchClient(item.userId, item.createdAt));
  Object.keys(balances).forEach(id => touchClient(id, null));
  Object.keys(referrals.users || {}).forEach(id => touchClient(id, referrals.users[id]?.createdAt));
  const clients = Array.from(clientMap.values())
    .sort((a, b) => b.lastActivityMs - a.lastActivityMs)
    .slice(0, 50)
    .map(({ lastActivityMs, ...client }) => client);

  const paidDeposits = deposits.filter(item => item.status === "paid");
  const pendingOrders = orders.filter(order => !["completed", "rejected"].includes(order.status)).length;
  const pendingDeposits = deposits.filter(item => item.status === "pending").length;
  res.set("Cache-Control", "no-store");
  res.json({
    pendingOrders,
    pendingDeposits,
    paidDepositVolume: Number(paidDeposits.reduce((sum, item) => sum + Number(item.amount || 0), 0).toFixed(6)),
    referralCount: Object.keys(referrals.users || {}).length,
    dailyOrders,
    recentOrders: orders.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 8).map(order => ({
      id: order.id,
      userId: String(order.userId),
      username: String(order.username || "").slice(0, 32),
      direction: order.direction,
      amount: Number(order.amount || 0),
      result: Number(order.result || 0),
      status: order.status,
      createdAt: order.createdAt
    })),
    recentDeposits: deposits.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 6).map(item => ({
      userId: String(item.userId),
      amount: Number(item.amount || 0),
      status: item.status,
      createdAt: item.createdAt
    })),
    updatedAt: new Date().toISOString()
  });
});


app.post("/api/admin/client/:userId", (req, res) => {
  const user = getUser(req);
  if (!user || String(user.id) !== String(ADMIN_CHAT_ID)) {
    return res.status(403).json({ error: "Нет доступа." });
  }
  const userId = String(req.params.userId || "");
  if (!/^\d{1,24}$/.test(userId)) return res.status(400).json({ error: "Некорректный ID клиента." });
  const clientOrders = orders.filter(order => String(order.userId) === userId);
  const lastOrder = clientOrders.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))[0];
  const client = {
    userId,
    name: String(lastOrder?.name || "").slice(0, 60),
    username: String(lastOrder?.username || "").slice(0, 32),
    orderCount: clientOrders.length,
    usdt: Number(balances[userId]?.USDT || 0),
    rub: Number(balances[userId]?.RUB || 0)
  };
  res.set("Cache-Control", "no-store");
  res.json({
    client,
    orders: clientOrders.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 10).map(order => ({
      id: order.id, direction: order.direction, amount: Number(order.amount || 0),
      result: Number(order.result || 0), status: order.status, createdAt: order.createdAt
    })),
    ledger: ledger.filter(item => String(item.userId) === userId)
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 10)
      .map(item => ({ type: item.type, description: item.description, currency: item.currency, change: Number(item.change || 0), createdAt: item.createdAt })),
    deposits: deposits.filter(item => String(item.userId) === userId)
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 8)
      .map(item => ({ amount: Number(item.amount || 0), status: item.status, createdAt: item.createdAt }))
  });
});


app.post("/api/admin/orders/:id/status", async (req, res) => {
  const user = getUser(req);
  if (!user || String(user.id) !== String(ADMIN_CHAT_ID)) {
    return res.status(403).json({ error: "Нет доступа." });
  }
  const status = String(req.body.status || "");
  if (!["processing", "completed", "rejected"].includes(status)) {
    return res.status(400).json({ error: "Недопустимый статус заявки." });
  }
  const order = findOrder(String(req.params.id || ""));
  if (!order) return res.status(404).json({ error: "Заявка не найдена." });
  if (["completed", "rejected"].includes(order.status)) {
    return res.status(409).json({ error: "Заявка уже завершена." });
  }
  if (order.status === status) {
    return res.status(409).json({ error: "Заявка уже находится в этом статусе." });
  }
  try {
    await setOrderStatus(order, status, order.adminMessageId || null);
    return res.json({ success: true, orderId: order.id, status: order.status, updatedAt: order.updatedAt });
  } catch (error) {
    console.error("Admin order status error:", error);
    return res.status(409).json({ error: error.message || "Не удалось изменить статус заявки." });
  }
});


// Admin operational dashboard: aggregated metrics and a small, sanitized recent activity feed.
app.post("/api/admin/overview", (req, res) => {
  const user = getUser(req);
  if (!user || String(user.id) !== String(ADMIN_CHAT_ID)) {
    return res.status(403).json({ error: "Нет доступа." });
  }
  const now = new Date();
  const dayKeys = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - (6 - index));
    return date.toISOString().slice(0, 10);
  });
  const dailyOrders = dayKeys.map(key => ({
    date: key,
    label: new Date(key + "T12:00:00").toLocaleDateString("ru-RU", { weekday: "short" }).replace(".", ""),
    count: orders.filter(order => String(order.createdAt || "").slice(0, 10) === key).length
  }));

  const clientMap = new Map();
  const touchClient = (id, date) => {
    const key = String(id);
    if (!key || key === "undefined") return;
    if (!clientMap.has(key)) clientMap.set(key, {
      userId: key, name: "", username: "", orderCount: 0,
      usdt: Number(balances[key]?.USDT || 0), rub: Number(balances[key]?.RUB || 0),
      lastActivity: null, lastActivityMs: 0
    });
    const client = clientMap.get(key);
    const time = date ? new Date(date).getTime() : 0;
    if (Number.isFinite(time) && time > client.lastActivityMs) {
      client.lastActivityMs = time;
      client.lastActivity = new Date(time).toISOString();
    }
    return client;
  };
  orders.forEach(order => {
    const client = touchClient(order.userId, order.createdAt);
    client.orderCount++;
    if (order.name) client.name = String(order.name).slice(0, 60);
    if (order.username) client.username = String(order.username).slice(0, 32);
  });
  deposits.forEach(item => touchClient(item.userId, item.createdAt));
  ledger.forEach(item => touchClient(item.userId, item.createdAt));
  Object.keys(balances).forEach(id => touchClient(id, null));
  Object.keys(referrals.users || {}).forEach(id => touchClient(id, referrals.users[id]?.createdAt));
  const clients = Array.from(clientMap.values())
    .sort((a, b) => b.lastActivityMs - a.lastActivityMs)
    .slice(0, 50)
    .map(({ lastActivityMs, ...client }) => client);

  const paidDeposits = deposits.filter(item => item.status === "paid");
  const pendingOrders = orders.filter(order => !["completed", "rejected"].includes(order.status)).length;
  const pendingDeposits = deposits.filter(item => item.status === "pending").length;
  res.set("Cache-Control", "no-store");
  res.json({
    pendingOrders,
    pendingDeposits,
    paidDepositVolume: Number(paidDeposits.reduce((sum, item) => sum + Number(item.amount || 0), 0).toFixed(6)),
    referralCount: Object.keys(referrals.users || {}).length,
    dailyOrders,
    recentOrders: orders.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 8).map(order => ({
      id: order.id,
      userId: String(order.userId),
      username: String(order.username || "").slice(0, 32),
      direction: order.direction,
      amount: Number(order.amount || 0),
      result: Number(order.result || 0),
      status: order.status,
      createdAt: order.createdAt
    })),
    recentDeposits: deposits.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 6).map(item => ({
      userId: String(item.userId),
      amount: Number(item.amount || 0),
      status: item.status,
      createdAt: item.createdAt
    })),
    updatedAt: new Date().toISOString()
  });
});


app.post("/api/admin/client/:userId", (req, res) => {
  const user = getUser(req);
  if (!user || String(user.id) !== String(ADMIN_CHAT_ID)) {
    return res.status(403).json({ error: "Нет доступа." });
  }
  const userId = String(req.params.userId || "");
  if (!/^\d{1,24}$/.test(userId)) return res.status(400).json({ error: "Некорректный ID клиента." });
  const clientOrders = orders.filter(order => String(order.userId) === userId);
  const clientDeposits = deposits.filter(item => String(item.userId) === userId);
  const clientLedger = ledger.filter(item => String(item.userId) === userId);
  const lastOrder = clientOrders.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))[0];
  const activityDates = [...clientOrders, ...clientDeposits, ...clientLedger].map(item => new Date(item.createdAt || 0).getTime()).filter(time => Number.isFinite(time) && time > 0);
  const completedOrders = clientOrders.filter(order => order.status === "completed");
  const client = {
    userId,
    name: String(lastOrder?.name || "").slice(0, 60),
    username: String(lastOrder?.username || "").slice(0, 32),
    orderCount: clientOrders.length,
    completedOrders: completedOrders.length,
    completedBuys: completedOrders.filter(order => order.direction === "buy").length,
    completedSells: completedOrders.filter(order => order.direction === "sell").length,
    paidDepositTotal: Number(clientDeposits.filter(item => item.status === "paid").reduce((sum, item) => sum + Number(item.amount || 0), 0).toFixed(6)),
    lastActivity: activityDates.length ? new Date(Math.max(...activityDates)).toISOString() : null,
    usdt: Number(balances[userId]?.USDT || 0),
    rub: Number(balances[userId]?.RUB || 0)
  };
  res.set("Cache-Control", "no-store");
  res.json({
    client,
    orders: clientOrders.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 10).map(order => ({
      id: order.id, direction: order.direction, amount: Number(order.amount || 0),
      result: Number(order.result || 0), status: order.status, createdAt: order.createdAt
    })),
    ledger: ledger.filter(item => String(item.userId) === userId)
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 10)
      .map(item => ({ type: item.type, description: item.description, currency: item.currency, change: Number(item.change || 0), createdAt: item.createdAt })),
    deposits: deposits.filter(item => String(item.userId) === userId)
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 8)
      .map(item => ({ amount: Number(item.amount || 0), status: item.status, createdAt: item.createdAt }))
  });
});

// Referral overview. Registration tracking is enabled; monetary rewards are not.
app.post("/api/my-referrals", (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: "Telegram authorization failed" });
  const userId = String(user.id);
  const invited = Object.values(referrals.users).filter(x => String(x.referrerId) === userId).length;
  res.json({ invited, link: "https://t.me/NexoraXchange_Bot?start=ref_" + userId });
});

// Support requests
app.post("/api/support", async (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: "Telegram authorization failed" });
  const message = String(req.body.message || "").trim();
  if (message.length < 5 || message.length > 2000) return res.status(400).json({ error: "Сообщение должно содержать от 5 до 2000 символов." });
  const ticketId = crypto.randomUUID().slice(0, 8).toUpperCase();
  const clientName = [user.first_name, user.last_name].filter(Boolean).join(" ") || "Пользователь";
  const ticket = {
    id: ticketId,
    userId: String(user.id),
    clientName,
    username: String(user.username || ""),
    message,
    status: "open",
    replies: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    adminMessageId: null
  };
  supportTickets.push(ticket);
  saveSupportTickets();
  try {
    const sent = await bot.sendMessage(ADMIN_CHAT_ID,
      "🆘 Обращение в поддержку NEXORA\nТикет: " + ticketId +
      "\nКлиент: " + clientName + " (ID " + user.id + ")" +
      (user.username ? "\n@" + user.username : "") + "\n\n" + message +
      "\n\nОтветьте на это сообщение, чтобы написать клиенту."
    );
    ticket.adminMessageId = sent.message_id;
    pendingSupportReplies.set(sent.message_id, { userId: String(user.id), id: ticketId });
    saveSupportTickets();
    return res.json({ success: true, ticketId });
  } catch (error) {
    supportTickets = supportTickets.filter(item => item.id !== ticketId);
    saveSupportTickets();
    console.error("Support forwarding error:", error.message);
    return res.status(502).json({ error: "Не удалось передать сообщение поддержке. Попробуйте позже." });
  }
});



app.post("/api/my-support-tickets", (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: "Telegram authorization failed" });
  res.set("Cache-Control", "no-store");
  const items = supportTickets
    .filter(ticket => String(ticket.userId) === String(user.id))
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .slice(0, 30)
    .map(ticket => ({
      id: ticket.id,
      message: ticket.message,
      status: ticket.status,
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      replies: (Array.isArray(ticket.replies) ? ticket.replies : []).map(reply => ({
        text: reply.text,
        createdAt: reply.createdAt
      }))
    }));
  return res.json({ tickets: items });
});

// Crypto Pay deposits
app.post("/api/deposits/crypto", async (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: "Не удалось подтвердить Telegram." });
  if (!CRYPTO_PAY_API_TOKEN) return res.status(503).json({ error: "Пополнение через Crypto Bot пока не настроено." });

  const amount = Number(req.body.amount);
  if (!Number.isFinite(amount) || amount < 1 || amount > 1000000 || !/^\d+(?:\.\d{1,6})?$/.test(String(req.body.amount))) {
    return res.status(400).json({ error: "Укажите сумму от 1 до 1 000 000 USDT (до 6 знаков после запятой)." });
  }

  const paymentId = crypto.randomUUID();
  const payload = "nexora:" + paymentId + ":" + String(user.id);
  try {
    const response = await fetch("https://pay.crypt.bot/api/createInvoice", {
      method: "POST",
      headers: {
        "Crypto-Pay-API-Token": CRYPTO_PAY_API_TOKEN,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        currency_type: "crypto",
        asset: "USDT",
        amount: amount.toFixed(6).replace(/0+$/, "").replace(/\.$/, ""),
        description: "Пополнение баланса NEXORA",
        payload,
        allow_comments: false,
        allow_anonymous: false,
        expires_in: 3600
      })
    });
    const data = await response.json();
    if (!response.ok || !data.ok || !data.result?.invoice_id || !data.result?.bot_invoice_url) {
      console.error("Crypto Pay invoice error:", data.error || response.status);
      return res.status(502).json({ error: "Не удалось создать счёт Crypto Pay. Попробуйте позже." });
    }

    deposits.push({
      paymentId,
      invoiceId: String(data.result.invoice_id),
      userId: String(user.id),
      amount: Number(data.result.amount),
      asset: data.result.asset,
      status: "pending",
      createdAt: new Date().toISOString(),
      expiresAt: data.result.expiration_date || null
    });
    saveFile(DEPOSITS_FILE, deposits);

    return res.json({
      success: true,
      paymentId,
      amount: Number(data.result.amount),
      asset: data.result.asset,
      payUrl: data.result.bot_invoice_url,
      expiresAt: data.result.expiration_date || null
    });
  } catch (error) {
    console.error("Crypto Pay create invoice error:", error.message);
    return res.status(502).json({ error: "Сервис оплаты временно недоступен." });
  }
});

app.post("/api/crypto-pay/webhook/:secret", (req, res) => {
  if (!CRYPTO_PAY_API_TOKEN) return res.sendStatus(503);
  if (req.params.secret !== CRYPTO_PAY_WEBHOOK_SECRET) return res.sendStatus(404);
  const signature = String(req.headers["crypto-pay-api-signature"] || "");
  const secret = crypto.createHash("sha256").update(CRYPTO_PAY_API_TOKEN).digest();
  const expected = crypto.createHmac("sha256", secret).update(req.rawBody || Buffer.alloc(0)).digest("hex");
  const a = Buffer.from(signature, "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);

  const update = req.body || {};
  if (update.update_type !== "invoice_paid") return res.sendStatus(200);
  const invoice = update.payload || {};
  if (invoice.status !== "paid") return res.sendStatus(200);

  const deposit = deposits.find(item => item.invoiceId === String(invoice.invoice_id));
  if (!deposit) return res.sendStatus(200);
  if (deposit.status === "paid") return res.sendStatus(200);
  if (invoice.asset !== "USDT" || Number(invoice.amount) !== Number(deposit.amount)) return res.sendStatus(400);

  const expectedPayload = "nexora:" + deposit.paymentId + ":" + deposit.userId;
  if (invoice.payload !== expectedPayload) return res.sendStatus(400);

  try {
    const alreadyCredited = ledger.some(item => item.orderId === deposit.invoiceId && item.type === "crypto_deposit");
    if (!alreadyCredited) {
      changeBalance(
        deposit.userId,
        "USDT",
        deposit.amount,
        "crypto_deposit",
        "Пополнение через Crypto Bot",
        deposit.invoiceId
      );
    }
    deposit.status = "paid";
    deposit.paidAt = invoice.paid_at || new Date().toISOString();
    saveFile(DEPOSITS_FILE, deposits);

    bot.sendMessage(
      deposit.userId,
      "<b>✅ Баланс NEXORA пополнен!</b>\n\n" +
      "Зачислено: <b>" + deposit.amount + " USDT</b>\n" +
      "Способ: Crypto Bot\n\nСредства доступны в вашем балансе.",
      { parse_mode: "HTML", reply_markup: notificationKeyboard() }
    ).catch(error => console.error("Deposit notification error:", error.message));
    bot.sendMessage(
      ADMIN_CHAT_ID,
      "💰 <b>Новое пополнение NEXORA</b>\nКлиент: <code>" + escapeHtml(deposit.userId) +
      "</code>\nСумма: <b>" + deposit.amount + " USDT</b>\nCrypto Pay invoice: <code>" +
      escapeHtml(deposit.invoiceId) + "</code>",
      { parse_mode: "HTML" }
    ).catch(() => {});
    return res.sendStatus(200);
  } catch (error) {
    console.error("Crypto Pay webhook processing error:", error.message);
    return res.sendStatus(500);
  }
});

// Return the status of one deposit owned by the authenticated Telegram user.
app.post("/api/deposits/status", (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: "Не удалось подтвердить Telegram." });
  const paymentId = String(req.body.paymentId || "");
  if (!/^[0-9a-f-]{36}$/i.test(paymentId)) return res.status(400).json({ error: "Некорректный идентификатор платежа." });
  const deposit = deposits.find(item => item.paymentId === paymentId && String(item.userId) === String(user.id));
  if (!deposit) return res.status(404).json({ error: "Платёж не найден." });
  res.set("Cache-Control", "no-store");
  return res.json({
    status: deposit.status,
    amount: deposit.amount,
    asset: deposit.asset,
    expiresAt: deposit.expiresAt,
    paidAt: deposit.paidAt || null
  });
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
      return res.status(400).json({
        error: "Invalid order data"
      });
    }

    if (
      (direction === "buy" && (value < 100 || value > 10000000)) ||
      (direction === "sell" && (value < 10 || value > 100000))
    ) {
      return res.status(400).json({
        error: "Amount is out of range"
      });
    }

    let clientRequisites = null;

    if (direction === "sell") {
      const list = requisites[String(user.id)] || [];

      clientRequisites = list.find(
        r => r.id === requisiteId
      );

      if (!clientRequisites) {
        return res.status(400).json({
          error: "requisite_required",
          message: "Сначала добавьте реквизиты."
        });
      }

      const current = getBalance(user.id).USDT;

      if (current + 0.0000001 < value) {
        return res.status(400).json({
          error: "insufficient_balance",
          message: `Недостаточно USDT. Доступно: ${current} USDT.`
        });
      }
    }

    const rate = direction === "buy" ? Number(rates.buy) : Number(rates.sell);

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

    // Reserve USDT for sale.
    orders.push(order);

    try {
      if (direction === "sell") {
        changeBalance(
          user.id,
          "USDT",
          -value,
          "sell_reserved",
          `Резерв USDT по заявке ${order.id}`,
          order.id
        );
      }

      const sent = await bot.sendMessage(
        ADMIN_CHAT_ID,
        orderMessage(order),
        {
          reply_markup: orderKeyboard(order)
        }
      );

      order.adminMessageId = sent.message_id;
      saveOrders();

      const directionLabel = direction === "buy" ? "Покупка USDT" : "Продажа USDT";
      const inputCurrency = direction === "buy" ? "RUB" : "USDT";
      const outputCurrency = direction === "buy" ? "USDT" : "RUB";
      const createdNotice =
        `<b>🆕 Заявка успешно создана!</b>\n` +
        `<i>NEXORA • Спасибо, что выбрали нас</i>\n\n` +
        `🧾 Номер: <code>${escapeHtml(order.id)}</code>\n` +
        `🔄 Направление: <b>${directionLabel}</b>\n` +
        `💸 Вы отдаёте: <b>${order.amount} ${inputCurrency}</b>\n` +
        `💎 Вы получаете: <b>${order.result} ${outputCurrency}</b>\n` +
        `📌 Статус: <b>Новая</b>\n\n` +
        `Мы будем сообщать вам обо всех изменениях заявки здесь.`;
      await bot.sendMessage(user.id, createdNotice, {
        parse_mode: "HTML",
        reply_markup: notificationKeyboard(),
        disable_web_page_preview: true
      }).catch(error => console.error("New order notification error:", error.message));

    } catch (error) {
      orders = orders.filter(
        item => item.id !== order.id
      );

      saveOrders();

      if (direction === "sell") {
        const alreadyReserved = ledger.some(
          x =>
            x.orderId === order.id &&
            x.type === "sell_reserved"
        );

        if (alreadyReserved) {
          changeBalance(
            user.id,
            "USDT",
            value,
            "sell_reservation_rollback",
            `Отмена резерва по заявке ${order.id}`,
            order.id
          );
        }
      }

      throw error;
    }

    return res.json({
      success: true,
      order,
      balance: getBalance(user.id)
    });

  } catch (error) {
    console.error("Order error:", error);

    res.status(500).json({
      error: "Server error"
    });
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
      .filter(
        order => String(order.userId) === String(user.id)
      )
      .sort(
        (a, b) =>
          new Date(b.createdAt) - new Date(a.createdAt)
      )
  });
});

// User balance and transaction history
app.post("/api/my-balance", (req, res) => {
  const user = getUser(req);

  if (!user) {
    return res.status(401).json({
      error: "Telegram authorization failed"
    });
  }

  const balance = getBalance(user.id);
  saveBalances();

  res.json({
    balance,

    history: ledger
      .filter(
        item => item.userId === String(user.id)
      )
      .sort(
        (a, b) =>
          new Date(b.createdAt) - new Date(a.createdAt)
      )
      .slice(0, 50)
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

// Add requisite
app.post("/api/requisites", (req, res) => {
  const user = getUser(req);

  if (!user) {
    return res.status(401).json({
      error: "Telegram authorization failed"
    });
  }

  const {
    type,
    bank,
    account,
    recipient,
    label
  } = req.body;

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
    (label && (
      typeof label !== "string" ||
      label.length > 50
    ))
  ) {
    return res.status(400).json({
      error: "Invalid requisite data"
    });
  }

  const userId = String(user.id);

  if (!requisites[userId]) {
    requisites[userId] = [];
  }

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

  res.json({
    success: true,
    requisite: item
  });
});

// Delete requisite
app.delete("/api/requisites/:id", (req, res) => {
  const user = getUser(req);

  if (!user) {
    return res.status(401).json({
      error: "Telegram authorization failed"
    });
  }

  const userId = String(user.id);
  const list = requisites[userId] || [];

  const updated = list.filter(
    item => item.id !== req.params.id
  );

  if (updated.length === list.length) {
    return res.status(404).json({
      error: "Requisite not found"
    });
  }

  requisites[userId] = updated;
  saveRequisites();

  res.json({ success: true });
});

bot.on("polling_error", error => {
  console.log("Telegram error:", error.message);
});

app.listen(PORT, () => {
  console.log(`NEXORA server started on port ${PORT}`);
});
