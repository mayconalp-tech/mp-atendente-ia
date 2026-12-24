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
            answer = generateMaluReply(message.text.body, message.from);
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

const customerFlows = new Map();
const DIGITAL_MENU_URL = "https://mayconalp-tech.github.io/mp-esquina-do-acai/";

function generateMaluReply(customerMessage, customerId = "default") {
  const text = customerMessage.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  const flow = customerFlows.get(customerId);
  const number = text.replace(/[^\d]/g, "");

  if (text.includes("cardapio digital") || text.includes("link do cardapio") || text === "digital") {
    customerFlows.delete(customerId);
    return "📲 Faça seu pedido diretamente pelo cardápio digital:\n" + DIGITAL_MENU_URL + "\n\nSe preferir, continuo seu atendimento por aqui! 😊";
  }

  if (flow?.step === "size" && /^[1-4]$/.test(number)) {
    const sizes = {"1":"400 ml — R$ 12","2":"H1 — R$ 15","3":"H2 M — R$ 21","4":"H2 G — R$ 27"};
    flow.size = sizes[number]; flow.step = "extras"; customerFlows.set(customerId, flow);
    return "Perfeito! Você escolheu " + flow.size + ". 💜\n\nAgora me diga quais adicionais deseja. Se não quiser nenhum, responda 0.\n\n📲 Cardápio digital: " + DIGITAL_MENU_URL;
  }
  if (flow?.step === "extras") {
    flow.extras = number === "0" || text.includes("nenhum") ? "Sem adicionais" : customerMessage.trim();
    flow.step = "fruits"; customerFlows.set(customerId, flow);
    return "🍓 Agora escolha as frutas que deseja. Escreva suas escolhas ou responda 0 se não quiser frutas.";
  }
  if (flow?.step === "fruits") {
    flow.fruits = number === "0" || text.includes("nenhum") ? "Sem frutas" : customerMessage.trim();
    flow.step = "sauces"; customerFlows.set(customerId, flow);
    return "🍫 Quais caldas você gostaria? Escreva suas escolhas ou responda 0 se não quiser caldas.";
  }
  if (flow?.step === "sauces") {
    flow.sauces = number === "0" || text.includes("nenhum") ? "Sem caldas" : customerMessage.trim();
    flow.step = "payment"; customerFlows.set(customerId, flow);
    return "Ótimo! 😊 Seu pedido até aqui:\n• Tamanho: " + flow.size + "\n• Adicionais: " + flow.extras + "\n• Frutas: " + flow.fruits + "\n• Caldas: " + flow.sauces + "\n\nComo deseja pagar?\n1️⃣ Pix\n2️⃣ Dinheiro\n\nOu finalize pelo cardápio digital: " + DIGITAL_MENU_URL;
  }
  if (flow?.step === "payment") {
    if (number === "1" || number === "2") {
      flow.payment = number === "1" ? "Pix" : "Dinheiro"; flow.step = "delivery"; customerFlows.set(customerId, flow);
      return "Você prefere entrega ou retirada na loja? Escreva sua opção.";
    }
    return "Escolha 1 para Pix ou 2 para dinheiro. Cardápio digital: " + DIGITAL_MENU_URL;
  }
  if (flow?.step === "delivery") {
    customerFlows.delete(customerId);
    return "Obrigado! 😊 Anotei suas escolhas: " + flow.size + ", " + flow.extras + ", " + flow.fruits + ", " + flow.sauces + ", pagamento " + flow.payment + " e " + customerMessage.trim() + ". A equipe ainda precisa confirmar disponibilidade, endereço e valor final.\n\nVocê também pode concluir pelo cardápio digital: " + DIGITAL_MENU_URL;
  }

  const choice = text.replace(/\s+/g, "").replace(/[^\d]/g, "");
  if (choice === "1") {
    customerFlows.set(customerId, {step:"size"});
    return "📋 CARDÁPIO E TAMANHOS\n\nEscolha uma opção:\n1️⃣ 400 ml — R$ 12\n2️⃣ H1 — R$ 15\n3️⃣ H2 M — R$ 21\n4️⃣ H2 G — R$ 27\n\nQual tamanho você quer? Responda de 1 a 4.\n\n📲 Se preferir, peça pelo cardápio digital: " + DIGITAL_MENU_URL;
  }
  if (choice === "2") {
    customerFlows.set(customerId, {step:"extras"});
    return "😊 Vamos escolher os adicionais! Diga quais deseja. Depois vou perguntar sobre frutas e caldas.\n\n📲 Cardápio digital: " + DIGITAL_MENU_URL;
  }
  if (choice === "3") return "🕖 Nosso horário de atendimento é das 19h às 23h45. Será um prazer atender você! 😊";
  if (choice === "4") {
    customerFlows.set(customerId, {step:"size"});
    return "Vamos montar seu pedido! 😊\n\n1️⃣ 400 ml — R$ 12\n2️⃣ H1 — R$ 15\n3️⃣ H2 M — R$ 21\n4️⃣ H2 G — R$ 27\n\nQual tamanho você quer? Responda de 1 a 4.\n\n📲 Ou peça diretamente: " + DIGITAL_MENU_URL;
  }

  if (["oi","ola","bom dia","boa tarde","boa noite","menu","começar","comecar"].some(v => text.includes(v))) {
    customerFlows.delete(customerId);
    return "Oi! 😊 Eu sou a Malú, atendente virtual da MP Esquina do Açaí!\n\nComo posso ajudar?\n1️⃣ Tamanhos, preços e cardápio\n2️⃣ Adicionais\n3️⃣ Horários de atendimento\n4️⃣ Fazer um pedido\n\n📲 Você também pode pedir diretamente pelo cardápio digital: " + DIGITAL_MENU_URL;
  }
  if (["horario","horarios","abre","aberto","funciona","fecha"].some(v => text.includes(v))) return "🕖 Nosso horário é das 19h às 23h45. 😊";
  return "Digite 1 para tamanhos e preços, 2 para adicionais, 3 para horários ou 4 para fazer um pedido.\n\n📲 Cardápio digital: " + DIGITAL_MENU_URL;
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
