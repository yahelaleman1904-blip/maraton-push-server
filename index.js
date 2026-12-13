const express = require("express");
const cors = require("cors");
const { initializeApp, cert } = require("firebase-admin/app");
const { getMessaging } = require("firebase-admin/messaging");

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
if (serviceAccount.private_key) {
  serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
}

initializeApp({
  credential: cert(serviceAccount),
});

app.get("/", (req, res) => {
  res.json({
    ok: true,
    status: "Servidor de notificaciones Maraton Navidad activo",
  });
});

app.post("/notify", async (req, res) => {
  const { token, title, body } = req.body;

  if (!token || !title || !body) {
    return res
      .status(400)
      .json({ error: "Faltan campos: token, title o body" });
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

// Helper reutilizable (acepta texto simple o partes multimodales con imágenes)
async function generateJsonWithGemini(
  promptOrParts,
  { temperature = 0.7, validate } = {}
) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const err = new Error("Falta GEMINI_API_KEY en Render");
    err.status = 500;
    throw err;
  }

  const parts = Array.isArray(promptOrParts)
    ? promptOrParts
    : [{ text: String(promptOrParts) }];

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
          contents: [{ parts }],
          generationConfig: {
            responseMimeType: "application/json",
            temperature,
          },
        }),
      });

      if (!response.ok) {
        const errText = await response.text();
        console.warn(`Modelo ${modelName} falló (${response.status}):`, errText);
        lastError = `Modelo ${modelName}: HTTP ${response.status}`;
        if (cachedWorkingModel === modelName) cachedWorkingModel = null;
        continue;
      }

      const data = await response.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) continue;

      const cleaned = rawText
        .replace(/```json/gi, "")
        .replace(/```/g, "")
        .trim();
      const parsed = JSON.parse(cleaned);

      if (validate && !validate(parsed)) {
        console.warn(`Modelo ${modelName} devolvió estructura incompleta`);
        continue;
      }

      cachedWorkingModel = modelName;
      return { modelUsed: modelName, data: parsed };
    } catch (innerErr) {
      console.warn(`Error intentando con ${modelName}:`, innerErr.message);
      lastError = innerErr.message;
    }
  }

  const err = new Error(`Gemini no respondió (${lastError})`);
  err.status = 502;
  throw err;
}

// Descarga miniaturas ligeras (w300) desde TMDB para que Gemini las analice visualmente
async function fetchTmdbThumbnails(imagePaths = []) {
  const validPaths = (Array.isArray(imagePaths) ? imagePaths : [])
    .filter((p) => typeof p === "string" && /^\/[a-zA-Z0-9._-]+$/.test(p))
    .slice(0, 10);

  const results = await Promise.all(
    validPaths.map(async (path) => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 7000);
        const res = await fetch(`https://image.tmdb.org/t/p/w300${path}`, {
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (!res.ok) return null;
        const arrBuf = await res.arrayBuffer();
        return {
          path,
          mimeType: res.headers.get("content-type") || "image/jpeg",
          base64: Buffer.from(arrBuf).toString("base64"),
        };
      } catch {
        return null;
      }
    })
  );

  return results.filter(Boolean);
}

// ==================== 1. QUIZ + TROFEO TEMÁTICO CON GEMINI ====================
app.post("/generate-quiz", async (req, res) => {
  try {
    const { title, overview = "" } = req.body || {};
    if (!title) {
      return res.status(400).json({ error: "Falta el título de la película" });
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

    const { modelUsed, data: parsed } = await generateJsonWithGemini(prompt, {
      temperature: 0.7,
      validate: (p) => Array.isArray(p?.questions) && p.questions.length >= 5,
    });

    console.log(`Quiz generado con éxito usando modelo gratuito: ${modelUsed}`);

    return res.json({
      modelUsed,
      questions: parsed.questions.slice(0, 5),
      theme: parsed.theme || {
        trophyTitle: `Fan de ${title}`,
        trophyIcon: "🎬",
        tagline: "¡Misión cinematográfica completada juntos!",
        emojis: ["🎬", "🍿", "✨"],
        colors: ["#ef4444", "#fbbf24", "#22c55e"],
      },
    });
  } catch (err) {
    console.error("Error en /generate-quiz:", err);
    res
      .status(err.status || 500)
      .json({ error: err.message || "Error interno generando el quiz" });
  }
});

// ==================== 2. 10 ESCENAS VISUALES (TMDB + GEMINI VISION) ====================
app.post("/generate-scenes", async (req, res) => {
  try {
    const {
      title,
      overview = "",
      count = 10,
      imagePaths = [],
    } = req.body || {};

    if (!title) {
      return res.status(400).json({ error: "Falta el título de la película." });
    }

    const safeCount = Math.max(5, Math.min(12, Number(count) || 10));
    const loadedImages = await fetchTmdbThumbnails(imagePaths);

    const buildTextOnlyPrompt = () => `
Eres un experto cinéfilo en español de México.
Película: "${title}"
Sinopsis de referencia: "${overview}"

Genera EXACTAMENTE ${safeCount} escenas más memorables e icónicas de TODA la película "${title}", repartidas obligatoriamente en todo el arco de la historia:
- 2 escenas del inicio
- 3 escenas del desarrollo / pasado / momentos cómicos o tiernos
- 3 escenas del clímax o giro principal
- 2 escenas del cierre y final emotivo

Devuelve ÚNICAMENTE un JSON válido:
{
  "highlightMoments": [
    {
      "id": "s1",
      "emoji": "🎄",
      "title": "Descripción clara de qué ocurre en esa escena (máximo 11 palabras)",
      "imageIndex": null
    }
  ]
}
`;

    let modelUsed = "";
    let parsed = null;

    // Si TMDB nos dio fotogramas reales, Gemini los VE para que foto y texto coincidan al 100%
    if (loadedImages.length > 0) {
      const missingCount = Math.max(0, safeCount - loadedImages.length);

      const visionIntro = `
Eres un experto cinéfilo en español de México.
Película: "${title}"
Sinopsis de referencia: "${overview}"

Te entrego ${loadedImages.length} capturas reales de la película "${title}", numeradas del índice 0 al ${
        loadedImages.length - 1
      }.

Tu tarea:
1. Observa CADA imagen con atención y redacta qué escena o momento exacto de "${title}" está mostrando esa imagen (máximo 11 palabras, claro y reconocible para quien vio la película). Usa el índice exacto de esa imagen en "imageIndex".
${
  missingCount > 0
    ? `2. Como solo hay ${loadedImages.length} imágenes, agrega exactamente ${missingCount} escenas icónicas adicionales de partes que falten (pasado, clímax o final emotivo) con "imageIndex": null para completar EXACTAMENTE ${safeCount} escenas.`
    : `2. Debes incluir las ${loadedImages.length} imágenes sin repetir ningún "imageIndex".`
}
3. Ordena el arreglo final "highlightMoments" cronológicamente desde el inicio hasta el final de la película.

Devuelve ÚNICAMENTE un JSON válido con esta estructura exacta:
{
  "highlightMoments": [
    {
      "id": "s1",
      "emoji": "🎄",
      "title": "Descripción breve y clara de lo que muestra la escena (máx 11 palabras)",
      "imageIndex": 0
    }
  ]
}
`;

      const parts = [{ text: visionIntro }];
      loadedImages.forEach((img, idx) => {
        parts.push({ text: `Imagen índice ${idx}:` });
        parts.push({
          inlineData: {
            mimeType: img.mimeType,
            data: img.base64,
          },
        });
      });

      try {
        const visionRes = await generateJsonWithGemini(parts, {
          temperature: 0.45,
          validate: (p) =>
            Array.isArray(p?.highlightMoments) &&
            p.highlightMoments.length >= Math.min(safeCount, 5),
        });
        modelUsed = visionRes.modelUsed;
        parsed = visionRes.data;
      } catch (visionErr) {
        console.warn(
          "Falló análisis visual, usando respaldo solo texto:",
          visionErr.message
        );
      }
    }

    // Respaldo solo texto cubriendo toda la película si no había imágenes o falló visión
    if (!parsed) {
      const textRes = await generateJsonWithGemini(buildTextOnlyPrompt(), {
        temperature: 0.65,
        validate: (p) =>
          Array.isArray(p?.highlightMoments) && p.highlightMoments.length >= 5,
      });
      modelUsed = textRes.modelUsed;
      parsed = textRes.data;
    }

    const cleanMoments = parsed.highlightMoments
      .slice(0, safeCount)
      .map((m, idx) => {
        const imgIdx =
          typeof m?.imageIndex === "number" &&
          m.imageIndex >= 0 &&
          m.imageIndex < loadedImages.length
            ? m.imageIndex
            : null;

        return {
          id: m?.id || `s${idx + 1}`,
          emoji: m?.emoji || "🎬",
          title: typeof m === "string" ? m : m?.title || `Escena ${idx + 1}`,
          imageUrl:
            imgIdx !== null
              ? `https://image.tmdb.org/t/p/w780${loadedImages[imgIdx].path}`
              : "",
        };
      });

    console.log(
      `Escenas (${cleanMoments.length}, fotos: ${
        cleanMoments.filter((x) => x.imageUrl).length
      }) generadas para "${title}" usando: ${modelUsed}`
    );

    return res.json({
      modelUsed,
      highlightMoments: cleanMoments,
    });
  } catch (err) {
    console.error("Error en /generate-scenes:", err);
    res
      .status(err.status || 500)
      .json({ error: err.message || "No se pudieron generar las escenas." });
  }
});

// ==================== 3. ADN CINÉFILO PERSONALIZADO (PERFIL) ====================
app.post("/generate-bio", async (req, res) => {
  try {
    const {
      name = "Cinéfilo",
      avgRating = "—",
      watchedCount = 0,
      dominantEmotion = "neutral",
      reviews = [],
    } = req.body || {};

    const reviewsSummary = (Array.isArray(reviews) ? reviews : [])
      .slice(0, 10)
      .map(
        (r) =>
          `- "${r.title}": ${r.rating || 0}/5 estrellas, tier="${
            r.tier || "sin tier"
          }", comentario="${(r.comment || "").slice(0, 80)}"`
      )
      .join("\n");

    const prompt = `
Eres un narrador divertido y cálido en español de México para una app de maratón navideño en pareja.
Analiza el historial cinéfilo de ${name}:
- Películas vistas: ${watchedCount}
- Promedio de estrellas: ${avgRating}
- Emoción dominante: ${dominantEmotion}
- Reseñas y Tier List:
${reviewsSummary || "Aún sin reseñas registradas."}

Devuelve ÚNICAMENTE un JSON válido con esta estructura exacta:
{
  "nickname": "Apodo cinéfilo navideño ingenioso con 1 emoji (máx 34 caracteres)",
  "summary": "Descripción divertida, cariñosa y personalizada de 2 a 3 frases (máx 240 caracteres) citando al menos 1 película real que haya calificado."
}
`;

    const { modelUsed, data: parsed } = await generateJsonWithGemini(prompt, {
      temperature: 0.8,
      validate: (p) => Boolean(p?.summary),
    });

    console.log(`Bio IA generada para ${name} usando: ${modelUsed}`);

    return res.json({
      modelUsed,
      nickname: parsed.nickname || "Cinéfil@ Navideñ@ 🎄",
      summary: parsed.summary,
    });
  } catch (err) {
    console.error("Error en /generate-bio:", err);
    res
      .status(err.status || 500)
      .json({ error: err.message || "No se pudo generar el ADN cinéfilo." });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor escuchando en puerto ${PORT}`);
});