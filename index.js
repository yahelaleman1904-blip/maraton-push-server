const express = require("express");
const cors = require("cors");
const { initializeApp, cert } = require("firebase-admin/app");
const { getMessaging } = require("firebase-admin/messaging");

const app = express();
app.use(cors());
app.use(express.json({ limit: "4mb" }));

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

// ==================== UTILIDADES DE FOTOGRAMAS (TMDB + YOUTUBE) ====================
function isAllowedImageUrl(url) {
  if (typeof url !== "string") return false;
  return (
    /^https:\/\/image\.tmdb\.org\/t\/p\/[a-z0-9_]+\/[a-zA-Z0-9._-]+$/.test(url) ||
    /^https:\/\/i\.ytimg\.com\/vi\/[a-zA-Z0-9_-]{11}\/(mq[123]|hq[123]|mqdefault|hqdefault)\.jpg$/.test(
      url
    )
  );
}

// Respaldo para películas poco conocidas: busca trailers/escenas en YouTube sin API key
async function findFallbackYoutubeIds(title, maxIds = 4) {
  try {
    const query = `${title} movie trailer scene`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5500);
    const res = await fetch(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
      {
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Accept-Language": "es-MX,es;q=0.9,en;q=0.8",
          Cookie: "CONSENT=YES+cb",
        },
      }
    );
    clearTimeout(timer);
    if (!res.ok) return [];

    const html = await res.text();
    const regex = /"videoId":"([a-zA-Z0-9_-]{11})"/g;
    const ids = [];
    const seen = new Set();
    let match;
    while ((match = regex.exec(html)) !== null && ids.length < maxIds) {
      const id = match[1];
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

async function downloadSingleCandidate(cand) {
  const tryUrls = Array.isArray(cand.tryThumbUrls)
    ? cand.tryThumbUrls
    : [cand.thumbUrl];

  for (let i = 0; i < tryUrls.length; i++) {
    const thumbUrl = tryUrls[i];
    const fullUrl = Array.isArray(cand.tryFullUrls)
      ? cand.tryFullUrls[i] || thumbUrl
      : cand.fullUrl || thumbUrl;

    if (!isAllowedImageUrl(thumbUrl) || !isAllowedImageUrl(fullUrl)) continue;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const res = await fetch(thumbUrl, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) continue;

      const arrBuf = await res.arrayBuffer();
      // Descarta placeholders grises/vacíos (< 3.5 KB)
      if (arrBuf.byteLength < 3500) continue;

      return {
        fullUrl,
        source: cand.source || "tmdb",
        mimeType: res.headers.get("content-type") || "image/jpeg",
        base64: Buffer.from(arrBuf).toString("base64"),
      };
    } catch {
      continue;
    }
  }
  return null;
}

async function buildVerifiedImagePool({
  title,
  imageCandidates = [],
  imagePaths = [],
  maxFinal = 18,
}) {
  const rawList = [];
  const seenKey = new Set();

  const pushCand = (cand) => {
    const key = cand.fullUrl || cand.tryFullUrls?.[0] || cand.thumbUrl;
    if (!key || seenKey.has(key)) return;
    seenKey.add(key);
    rawList.push(cand);
  };

  // 1. Candidatos enviados por el frontend (TMDB + YouTube clips/trailers)
  if (Array.isArray(imageCandidates) && imageCandidates.length > 0) {
    imageCandidates.forEach((c) => {
      if (c?.source === "yt" && c.ytId && /^[a-zA-Z0-9_-]{11}$/.test(c.ytId)) {
        const frame = [1, 2, 3].includes(c.frame) ? c.frame : 2;
        pushCand({
          source: "yt",
          tryThumbUrls: [
            `https://i.ytimg.com/vi/${c.ytId}/mq${frame}.jpg`,
            `https://i.ytimg.com/vi/${c.ytId}/hq${frame}.jpg`,
          ],
          tryFullUrls: [
            `https://i.ytimg.com/vi/${c.ytId}/mq${frame}.jpg`,
            `https://i.ytimg.com/vi/${c.ytId}/hq${frame}.jpg`,
          ],
        });
      } else if (c?.thumbUrl && c?.fullUrl) {
        pushCand({
          source: c.source || "tmdb",
          thumbUrl: c.thumbUrl,
          fullUrl: c.fullUrl,
        });
      }
    });
  }

  // Compatibilidad con formato anterior imagePaths
  if (Array.isArray(imagePaths)) {
    imagePaths.forEach((p) => {
      if (typeof p === "string" && /^\/[a-zA-Z0-9._-]+$/.test(p)) {
        pushCand({
          source: "tmdb",
          thumbUrl: `https://image.tmdb.org/t/p/w300${p}`,
          fullUrl: `https://image.tmdb.org/t/p/w780${p}`,
        });
      }
    });
  }

  // Descargar los primeros 22 candidatos en paralelo
  const firstBatch = await Promise.all(
    rawList.slice(0, 22).map((c) => downloadSingleCandidate(c))
  );
  let loaded = firstBatch.filter(Boolean);

  // 2. Si es película poco conocida y juntamos menos de 13 fotogramas, buscar trailers/escenas en YouTube
  if (loaded.length < 13 && title) {
    const ytIds = await findFallbackYoutubeIds(title, 4);
    const extraCands = [];
    ytIds.forEach((ytId) => {
      [1, 2, 3].forEach((frame) => {
        const key = `https://i.ytimg.com/vi/${ytId}/mq${frame}.jpg`;
        if (!seenKey.has(key)) {
          seenKey.add(key);
          extraCands.push({
            source: "yt",
            tryThumbUrls: [
              `https://i.ytimg.com/vi/${ytId}/mq${frame}.jpg`,
              `https://i.ytimg.com/vi/${ytId}/hq${frame}.jpg`,
            ],
            tryFullUrls: [
              `https://i.ytimg.com/vi/${ytId}/mq${frame}.jpg`,
              `https://i.ytimg.com/vi/${ytId}/hq${frame}.jpg`,
            ],
          });
        }
      });
    });

    if (extraCands.length > 0) {
      const extraBatch = await Promise.all(
        extraCands.slice(0, 12).map((c) => downloadSingleCandidate(c))
      );
      loaded = loaded.concat(extraBatch.filter(Boolean));
    }
  }

  // Deduplicar por fullUrl y limitar al máximo que enviamos a Gemini
  const uniqueLoaded = [];
  const usedUrls = new Set();
  for (const img of loaded) {
    if (!usedUrls.has(img.fullUrl)) {
      usedUrls.add(img.fullUrl);
      uniqueLoaded.push(img);
    }
    if (uniqueLoaded.length >= maxFinal) break;
  }

  return uniqueLoaded;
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

// ==================== 2. 10 ESCENAS VISUALES (SIEMPRE CON IMAGEN REAL) ====================
app.post("/generate-scenes", async (req, res) => {
  try {
    const {
      title,
      overview = "",
      count = 10,
      imageCandidates = [],
      imagePaths = [],
    } = req.body || {};

    if (!title) {
      return res.status(400).json({ error: "Falta el título de la película." });
    }

    const requestedCount = Math.max(5, Math.min(12, Number(count) || 10));
    const loadedImages = await buildVerifiedImagePool({
      title,
      imageCandidates,
      imagePaths,
      maxFinal: 18,
    });

    if (loadedImages.length === 0) {
      return res.status(404).json({
        error: "No se encontraron fotogramas reales disponibles para esta película.",
      });
    }

    const targetCount = Math.min(requestedCount, loadedImages.length);

    const visionIntro = `
Eres un curador experto de cine en español de México.
Película: "${title}"
Sinopsis de referencia: "${overview}"

Te entrego ${loadedImages.length} imágenes candidatas de "${title}" numeradas del índice 0 al ${
      loadedImages.length - 1
    }.

REGLAS OBLIGATORIAS:
1. Debes elegir EXACTAMENTE ${targetCount} imágenes distintas de las candidatas y asignar a CADA UNA su índice entero exacto en "imageIndex" (0 a ${
      loadedImages.length - 1
    }). **ESTÁ ESTRICTAMENTE PROHIBIDO usar null o inventar escenas sin imagen.**
2. Prioriza FOTOGRAMAS REALES dentro de la película (personajes actuando, diálogos, escenarios, momentos graciosos, emotivos o del clímax). Evita al máximo pósters con texto gigante, logos, pantallas negras, escenas repetidas o videos no relacionados.
3. Observa cada fotograma que elegiste y escribe una descripción natural, precisa y reconocible de QUÉ está pasando en esa escena dentro de "${title}" (máximo 11 palabras).
   - PROHIBIDO mencionar "póster", "portada", "tráiler", "imagen", "fotograma", "promocional" o "primer plano".
   - Si no estás 100% seguro del nombre de un personaje secundario, describe la acción que realmente se ve en la escena conectada a la historia de "${title}" sin inventar hechos falsos.
4. Ordena las ${targetCount} escenas cronológicamente desde el inicio hasta el final de la película.

Devuelve ÚNICAMENTE un JSON válido con esta estructura exacta:
{
  "highlightMoments": [
    {
      "id": "s1",
      "emoji": "🎄",
      "title": "Descripción clara de la escena que se ve en la foto (máx 11 palabras)",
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

    const { modelUsed, data: parsed } = await generateJsonWithGemini(parts, {
      temperature: 0.4,
      validate: (p) =>
        Array.isArray(p?.highlightMoments) && p.highlightMoments.length >= 3,
    });

    // Garantiza que CADA tarjeta tenga su imagen real única (nunca tarjetas vacías con solo emoji)
    const usedIndices = new Set();
    const cleanMoments = [];

    for (const m of parsed.highlightMoments) {
      if (cleanMoments.length >= targetCount) break;
      const idx = m?.imageIndex;
      if (
        typeof idx !== "number" ||
        !Number.isInteger(idx) ||
        idx < 0 ||
        idx >= loadedImages.length ||
        usedIndices.has(idx)
      ) {
        continue;
      }
      usedIndices.add(idx);

      const rawTitle =
        typeof m === "string"
          ? m
          : (m?.title || "").trim() || `Momento clave ${cleanMoments.length + 1}`;

      cleanMoments.push({
        id: `s${cleanMoments.length + 1}`,
        emoji: m?.emoji || "🎬",
        title: rawTitle,
        imageUrl: loadedImages[idx].fullUrl,
      });
    }

    // Si Gemini dejó menos de targetCount por índices inválidos, completamos con imágenes reales restantes
    if (cleanMoments.length < targetCount) {
      const remaining = loadedImages
        .map((img, i) => ({ img, i }))
        .filter(({ i }) => !usedIndices.has(i));

      for (const { img } of remaining) {
        if (cleanMoments.length >= targetCount) break;
        cleanMoments.push({
          id: `s${cleanMoments.length + 1}`,
          emoji: "🎬",
          title: `Escena destacada de ${title}`,
          imageUrl: img.fullUrl,
        });
      }
    }

    console.log(
      `Escenas visuales (${cleanMoments.length}/${loadedImages.length} candidatas) para "${title}" usando: ${modelUsed}`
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