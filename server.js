const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const TelegramBot = require("node-telegram-bot-api");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(helmet());
app.use(cors({
  origin: "https://yang14114.github.io"
}));
app.use(express.json({ limit: "10kb" }));

if (!process.env.BOT_TOKEN) {
  throw new Error("BOT_TOKEN is missing");
}

const bot = new TelegramBot(process.env.BOT_TOKEN, {
  polling: true
});

bot.onText(/\/start/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    "Добро пожаловать в NEXORA! 👋\n\nЗдесь скоро будет доступен обмен USDT/RUB."
  );
});

bot.on("polling_error", (error) => {
  console.log("Telegram error:", error.message);
});

app.get("/", (req, res) => {
  res.json({
    project: "NEXORA",
    status: "online",
    message: "Server is working!"
  });
});

app.get("/api/status", (req, res) => {
  res.json({ status: "ok" });
});

app.listen(PORT, () => {
  console.log(`NEXORA server started on port ${PORT}`);
});
