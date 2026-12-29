const express = require("express");
const cors = require("cors");
const helmet = require("helmet");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(helmet());
app.use(cors({
  origin: "https://yang14114.github.io"
}));
app.use(express.json({ limit: "10kb" }));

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
