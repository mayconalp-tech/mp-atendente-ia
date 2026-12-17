const express = require("express");
const crypto = require("node:crypto");

const app = express();
app.use(express.json({
  verify: (req, res, buf) => { req.rawBody = buf; }
}));

const PORT = Number(process.env.PORT || 3000);
const VERIFY_TOKEN = process.env.WEBHOOK_VERIFY_TOKEN;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const API_VERSION = process.env.WHATSAPP_API_VERSION || "v23.0";
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";

app.get("/", (_req, res) => {
  res.status(200).send("Malú da MP está online.");
});

app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && VERIFY_TOKEN && token === VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

function validMetaSignature(req) {
  const secret = process.env.META_APP_SECRET;
  // Sem o segredo do aplicativo, nenhuma chamada de webhook é aceita.
  if (!secret) return false;

  const signature = req.get("x-hub-signature-256") || "";
  const expected = "sha256=" + crypto
    .createHmac("sha256", secret)
    .update(req.rawBody || Buffer.from(""))
    .digest("hex");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post("/webhook", async (req, res) => {
  if (!validMetaSignature(req)) return res.sendStatus(401);

  // Confirma o recebimento rapidamente para a Meta.
  res.sendStatus(200);

  try {
    const entries = req.body?.entry || [];
    for (const entry of entries) {
      for (const change of entry.changes || []) {
        const value = change.value || {};
        for (const message of value.messages || []) {
          if (message.type !== "text" || !message.from || !message.text?.body) continue;
          const answer = await generateMaluReply(message.text.body);
          await sendWhatsAppText(message.from, answer);
        }
      }
    }
  } catch (error) {
    console.error("Erro ao processar webhook:", error.message);
  }
});

async function generateMaluReply(customerMessage) {
  if (!OPENAI_API_KEY) {
    return "Oi! Sou a Malú, atendente virtual da MP Esquina do Açaí. Nosso atendimento automático está sendo configurado. Em breve poderei ajudar você!";
  }

  const systemPrompt = `Você é Malú, atendente virtual da MP Esquina do Açaí.
Responda em português brasileiro, com simpatia, clareza e mensagens curtas.
Ajude com dúvidas sobre o cardápio e pedidos, mas nunca invente preços, sabores disponíveis,
prazo de entrega, taxa, disponibilidade ou confirmação de pagamento.
Se faltar informação, diga que vai encaminhar para a equipe.
Cardápio conhecido:
- 400 ml: R$ 12
- H1: R$ 15
- H2 M: R$ 21
- H2 G: R$ 27
Adicionais conhecidos: acompanhamento extra R$ 2; calda extra R$ 2; paçoca extra R$ 1.
Não diga que um pedido foi realizado ou pago sem confirmação do sistema.`;

  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: customerMessage }
      ],
      temperature: 0.4,
      max_tokens: 250
    })
  });

  if (!response.ok) {
    const details = await response.text();
    console.error("OpenAI respondeu com erro:", response.status, details);
    return "Tive uma instabilidade para responder agora. Pode repetir sua mensagem daqui a pouquinho?";
  }

  const data = await response.json();
  return data.choices?.[0]?.message?.content?.trim()
    || "Não consegui entender direitinho. Pode me explicar de outra forma?";
}

async function sendWhatsAppText(to, body) {
  if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID) {
    console.log("WhatsApp ainda não configurado. Mensagem recebida de:", to);
    return;
  }

  const response = await fetch(
    `https://graph.facebook.com/${API_VERSION}/${PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${WHATSAPP_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "text",
        text: { preview_url: false, body }
      })
    }
  );

  if (!response.ok) {
    const details = await response.text();
    throw new Error(`Falha ao enviar WhatsApp (${response.status}): ${details}`);
  }
}

app.listen(PORT, () => {
  console.log(`Servidor da Malú iniciado na porta ${PORT}`);
});
