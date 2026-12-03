const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");

const app = express();
app.use(cors());
app.use(express.json());

// Lee la llave privada desde la variable de entorno en Render
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

app.get("/", (req, res) => {
  res.json({ ok: true, status: "Servidor de notificaciones Maraton Navidad activo" });
});

app.post("/notify", async (req, res) => {
  const { token, title, body } = req.body;

  if (!token || !title || !body) {
    return res.status(400).json({ error: "Faltan campos: token, title o body" });
  }

  try {
    const response = await admin.messaging().send({
      token,
      notification: { title, body },
      android: {
        priority: "high",
        notification: {
          sound: "default",
        },
      },
    });
    res.json({ ok: true, messageId: response });
  } catch (err) {
    console.error("Error enviando FCM:", err);
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor escuchando en puerto ${PORT}`);
});