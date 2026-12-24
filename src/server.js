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
const API_VERSION = process.env.WHATSAPP_API_VERSION || "v27.0";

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
  // Registra apenas metadados técnicos, sem gravar o conteúdo nem o telefone do cliente.
  console.log("Webhook POST recebido", {
    hasSignature: Boolean(req.get("x-hub-signature-256")),
    object: req.body?.object || null
  });

  if (!validMetaSignature(req)) {
    console.error("Webhook rejeitado: assinatura Meta inválida ou META_APP_SECRET divergente.");
    return res.sendStatus(401);
  }

  // Confirma o recebimento rapidamente para a Meta.
  res.sendStatus(200);

  try {
    const entries = req.body?.entry || [];
    console.log("Webhook validado. Quantidade de entradas:", entries.length);
    for (const entry of entries) {
      for (const change of entry.changes || []) {
        const value = change.value || {};
        for (const message of value.messages || []) {
          if (!message.from) continue;
          let answer;
          if (message.type === "text" && message.text?.body) {
            answer = generateMaluReply(message.text.body);
          } else {
            answer = "No momento consigo entender mensagens de texto. Escreva sua dúvida que vou tentar ajudar! 😊";
          }
          await sendWhatsAppText(message.from, answer);
        }
      }
    }
  } catch (error) {
    console.error("Erro ao processar webhook:", error.message);
  }
});

function generateMaluReply(customerMessage) {
  const text = customerMessage
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();

  const choice = text.replace(/[\\uFE0F\\u20E3]/g, "").trim();

  // Reconhece as opções numéricas do menu inicial, inclusive os emojis de número.
  if (/^(?:opcao\\s*)?1$/.test(choice)) {
    return "📋 Cardápio da MP Esquina do Açaí:\\n🥤 400 ml: R$ 12\\n🥤 H1: R$ 15\\n🥤 H2 M: R$ 21\\n🥤 H2 G: R$ 27\\n\\nQual tamanho você gostaria de pedir? 😊";
  }
  if (/^(?:opcao\\s*)?2$/.test(choice)) {
    return "😊 Sobre os adicionais: a disponibilidade de acompanhamentos, caldas e paçoca pode variar. Diga qual tamanho de açaí deseja e nossa equipe poderá confirmar as opções disponíveis.";
  }
  if (/^(?:opcao\\s*)?3$/.test(choice)) {
    return "🕖 Nosso horário de atendimento é das 19h às 23h45. Será um prazer atender você! 😊";
  }
  if (/^(?:opcao\\s*)?4$/.test(choice)) {
    return "Vamos montar seu pedido! 😊 Primeiro, escolha o tamanho: 400 ml (R$ 12), H1 (R$ 15), H2 M (R$ 21) ou H2 G (R$ 27).";
  }

  const has = (...terms) => terms.some(term => text.includes(term));

  if (has("humano", "atendente", "pessoa", "falar com alguem", "equipe")) {
    return "Claro! 😊 Vou encaminhar sua mensagem para a equipe da MP Esquina do Açaí. Assim que possível, alguém continua seu atendimento.";
  }

  if (has("cardapio", "preco", "precos", "valor", "valores", "tamanho", "tamanhos")) {
    return "Nosso cardápio tem estas opções:\n🥤 400 ml: R$ 12\n🥤 H1: R$ 15\n🥤 H2 M: R$ 21\n🥤 H2 G: R$ 27\n\nSe quiser, me diga qual tamanho você deseja! 😊";
  }

  if (has("adicional", "acompanhamento", "calda", "pacoca", "paçoca", "extra")) {
    return "Temos estes adicionais:\n• Acompanhamento extra: R$ 2\n• Calda extra: R$ 2\n• Paçoca extra: R$ 1\n\nQuer saber mais alguma coisa? 😊";
  }

  if (has("horario", "horarios", "abre", "aberto", "funciona", "fecha")) {
    return "Nosso horário de atendimento informado é das 19h às 23h45. 😊";
  }

  if (has("pix", "dinheiro", "cartao", "cartão", "pagamento", "pagar")) {
    return "Sobre o pagamento, temos opções de Pix e dinheiro. Para confirmar a melhor forma para seu pedido, nossa equipe pode ajudar. 😊";
  }

  if (has("entrega", "entregar", "frete", "taxa", "retirada", "buscar")) {
    return "Para confirmar entrega, taxa e disponibilidade na sua região, preciso consultar nossa equipe. 😊";
  }

  if (has("pedido", "pedir", "quero", "comprar", "fazer pedido")) {
    return "Vamos montar seu pedido! 😊 Me diga qual tamanho você quer: 400 ml, H1, H2 M ou H2 G.";
  }

  if (has("oi", "ola", "bom dia", "boa tarde", "boa noite", " tudo bem", "menu", "começar", "comecar")) {
    return "Oi! 😊 Eu sou a Malú, atendente virtual da MP Esquina do Açaí!\n\nPosso ajudar com:\n1️⃣ Cardápio e preços\n2️⃣ Adicionais\n3️⃣ Horários\n4️⃣ Como fazer seu pedido\n\nÉ só escrever sua dúvida!";
  }

  return "Obrigada pela mensagem! 😊 Ainda estou aprendendo a atender por aqui. Você pode perguntar sobre cardápio, preços, adicionais, horários ou pedir para falar com a equipe.";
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
