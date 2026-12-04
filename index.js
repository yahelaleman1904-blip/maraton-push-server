const express = require("express");
const cors = require("cors");
const { initializeApp, cert } = require("firebase-admin/app");
const { getMessaging } = require("firebase-admin/messaging");

const app = express();
app.use(cors());
app.use(express.json());

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
if (serviceAccount.private_key) {
  serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
}

initializeApp({
  credential: cert(serviceAccount),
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
    const response = await getMessaging().send({
      token,
      notification: { title, body },
      android: {
        priority: "high",
        notification: {
          channelId: "maraton_harry_potter_v1",
          sound: "hedwig_theme",
        },
      },
    });
    res.json({ ok: true, messageId: response });
  } catch (err) {
    console.error("Error enviando FCM:", err);
    res.status(500).json({ error: err.message });
  }
});

// ==================== SELECTOR AUTOMÁTICO DE MODELOS GRATUITOS ====================
let cachedWorkingModel = null;

async function getFreeFlashModels(apiKey) {
  const fallbackList = [
    "gemini-3.5-flash-lite",
    "gemini-2.5-flash-lite",
    "gemini-2.0-flash-lite",
    "gemini-2.0-flash",
  ];

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`
    );
    if (!res.ok) return fallbackList;

    const data = await res.json();
    const models = (data.models || [])
      .filter((m) => {
        const name = (m.name || "").replace("models/", "").toLowerCase();
        const supportsText = (m.supportedGenerationMethods || []).includes(
          "generateContent"
        );
        // Solo modelos flash/flash-lite de texto (nunca pro, ultra, audio, imagen ni tts)
        const isFreeFlash =
          name.startsWith("gemini-") &&
          name.includes("flash") &&
          !name.includes("image") &&
          !name.includes("audio") &&
          !name.includes("tts") &&
          !name.includes("live") &&
          !name.includes("thinking");
        return supportsText && isFreeFlash;
      })
      .map((m) => m.name.replace("models/", ""));

    // Priorizar: primero flash-lite más recientes, luego flash normales
    models.sort((a, b) => {
      const aLite = a.includes("lite") ? 1 : 0;
      const bLite = b.includes("lite") ? 1 : 0;
      if (aLite !== bLite) return bLite - aLite;
      return b.localeCompare(a);
    });

    return models.length > 0 ? models : fallbackList;
  } catch {
    return fallbackList;
  }
}

// ==================== QUIZ + TROFEO TEMÁTICO CON GEMINI ====================
app.post("/generate-quiz", async (req, res) => {
  try {
    const { title, overview = "" } = req.body || {};
    if (!title) {
      return res.status(400).json({ error: "Falta el título de la película" });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "Falta GEMINI_API_KEY en Render" });
    }

    const prompt = `
Eres un experto en cine y juegos de trivia divertidos en español de México.
Película: "${title}"
Sinopsis de referencia: "${overview}"

Genera un JSON EXACTO con esta estructura:
{
  "questions": [
    {
      "question": "Pregunta corta y clara sobre la película (máx 110 caracteres)",
      "options": ["Opción A", "Opción B", "Opción C", "Opción D"],
      "correctIndex": 0
    }
  ],
  "theme": {
    "trophyTitle": "Nombre gracioso y temático del trofeo de esta peli (máx 32 caracteres)",
    "trophyIcon": "1 solo emoji representativo de la película",
    "tagline": "Frase corta festiva al completarla juntos (máx 70 caracteres)",
    "emojis": ["🎄", "🍿", "✨"],
    "colors": ["#ef4444", "#fbbf24", "#22c55e"]
  }
}

Reglas:
- Exactamente 5 preguntas en "questions", de dificultad media (que alguien que SÍ vio la película pueda contestar en 10 segundos).
- Exactamente 4 opciones cortas por pregunta.
- "correctIndex" debe ser un número entero entre 0 y 3.
- "colors" debe tener 3 colores en formato hexadecimal acordes a la película.
- Responde ÚNICAMENTE con el JSON válido, sin texto adicional.
`;

    // Si ya tenemos un modelo funcionando en caché, lo probamos primero
    let candidates = cachedWorkingModel ? [cachedWorkingModel] : [];
    const discovered = await getFreeFlashModels(apiKey);
    for (const m of discovered) {
      if (!candidates.includes(m)) candidates.push(m);
    }

    let lastError = "Ningún modelo gratuito respondió";

    for (const modelName of candidates) {
      try {
        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;

        const response = await fetch(geminiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              responseMimeType: "application/json",
              temperature: 0.7,
            },
          }),
        });

        if (!response.ok) {
          const errText = await response.text();
          console.warn(`Modelo ${modelName} falló (${response.status}):`, errText);
          lastError = `Modelo ${modelName}: HTTP ${response.status}`;
          if (cachedWorkingModel === modelName) cachedWorkingModel = null;
          continue; // Prueba automáticamente el siguiente modelo gratuito
        }

        const data = await response.json();
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!rawText) continue;

        const parsed = JSON.parse(rawText);
        if (!Array.isArray(parsed.questions) || parsed.questions.length < 5) {
          continue;
        }

        // Guardar en caché el modelo que sí funcionó
        cachedWorkingModel = modelName;
        console.log(`Quiz generado con éxito usando modelo gratuito: ${modelName}`);

        return res.json({
          modelUsed: modelName,
          questions: parsed.questions.slice(0, 5),
          theme: parsed.theme || {
            trophyTitle: `Fan de ${title}`,
            trophyIcon: "🎬",
            tagline: "¡Misión cinematográfica completada juntos!",
            emojis: ["🎬", "🍿", "✨"],
            colors: ["#ef4444", "#fbbf24", "#22c55e"],
          },
        });
      } catch (innerErr) {
        console.warn(`Error intentando con ${modelName}:`, innerErr.message);
        lastError = innerErr.message;
      }
    }

    res.status(502).json({ error: `Gemini no respondió (${lastError})` });
  } catch (err) {
    console.error("Error en /generate-quiz:", err);
    res.status(500).json({ error: "Error interno generando el quiz" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor escuchando en puerto ${PORT}`);
});