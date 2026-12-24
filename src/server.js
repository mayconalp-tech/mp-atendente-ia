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

function parseOrderText(message) {
  const raw = message.trim();
  const normalized = raw.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const result = { fruits: [], extras: [], sauces: [], size: null };
  const sizePatterns = [
    { re: /\b400\s*ml\b/, value: "400 ml — R$ 12" },
    { re: /\bh1\b/, value: "H1 — R$ 15" },
    { re: /\bh2\s*m\b/, value: "H2 M — R$ 21" },
    { re: /\bh2\s*g\b/, value: "H2 G — R$ 27" }
  ];
  for (const item of sizePatterns) if (item.re.test(normalized)) result.size = item.value;

  const sauceWords = ["calda de morango", "morango", "leite condensado", "chocolate"];
  const fruitWords = ["banana", "manga", "morango", "kiwi", "uva", "abacaxi", "maca"];
  const extraWords = ["granola", "amendoim", "leite em po", "leite", "pacoca", "confete", "jujuba", "castanha"];

  for (const word of fruitWords) {
    if (normalized.includes(word) && !result.fruits.includes(word)) result.fruits.push(word);
  }
  for (const word of extraWords) {
    if (normalized.includes(word) && !result.extras.includes(word)) result.extras.push(word);
  }
  for (const word of sauceWords) {
    if (normalized.includes(word) && !result.sauces.includes(word)) result.sauces.push(word);
  }
  // Morango pode ser fruta ou calda; quando aparece como "calda de morango", fica só em caldas.
  if (normalized.includes("calda de morango")) result.fruits = result.fruits.filter(x => x !== "morango");
  return result;
}

function orderSummary(flow) {
  return "🧾 CONFIRME SEU PEDIDO:\\n" +
    "• Tamanho: " + (flow.size || "Ainda não escolhido") + "\\n" +
    "• Frutas: " + (flow.fruits?.join(", ") || "Nenhuma informada") + "\\n" +
    "• Acompanhamentos/adicionais: " + (flow.extras?.join(", ") || "Nenhum informado") + "\\n" +
    "• Caldas: " + (flow.sauces?.join(", ") || "Nenhuma informada") + "\\n\\n" +
    "Está tudo certinho? Responda SIM para confirmar ou escreva o que deseja alterar. 😊";
}

function generateMaluReply(customerMessage, customerId = "default") {
  const text = customerMessage.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  const flow = customerFlows.get(customerId);
  const number = text.replace(/[^\d]/g, "");
  const parsed = parseOrderText(customerMessage);
  const hasIngredients = parsed.fruits.length || parsed.extras.length || parsed.sauces.length;

  if (text.includes("cardapio digital") || text.includes("link do cardapio") || text === "digital") {
    customerFlows.delete(customerId);
    return "📲 Faça seu pedido diretamente pelo cardápio digital:\n" + DIGITAL_MENU_URL + "\n\nSe preferir, continuo seu atendimento por aqui! 😊";
  }

  // Aceita o pedido inteiro em uma única mensagem, mesmo fora da sequência de perguntas.
  if (hasIngredients || parsed.size) {
    const next = flow || {};
    if (parsed.size) next.size = parsed.size;
    if (hasIngredients) {
      next.fruits = parsed.fruits;
      next.extras = parsed.extras;
      next.sauces = parsed.sauces;
    }
    next.step = next.size ? "confirm" : "size";
    customerFlows.set(customerId, next);
    if (!next.size) {
      return "Entendi suas escolhas! 💜 Só falta escolher o tamanho do açaí:\n1️⃣ 400 ml — R$ 12\n2️⃣ H1 — R$ 15\n3️⃣ H2 M — R$ 21\n4️⃣ H2 G — R$ 27\n\nResponda de 1 a 4.\n\n" + orderSummary(next);
    }
    return orderSummary(next);
  }

  if (flow?.step === "confirm") {
    if (["sim", "confirmo", "esta certo", "tudo certo", "isso"].some(v => text === v || text.includes(v))) {
      flow.step = "payment";
      customerFlows.set(customerId, flow);
      return "Pedido conferido! 💜 Como deseja pagar?\n1️⃣ Pix\n2️⃣ Dinheiro\n\nA confirmação final de disponibilidade e valor será feita pela equipe.";
    }
    const revised = parseOrderText(customerMessage);
    if (revised.size) flow.size = revised.size;
    if (revised.fruits.length) flow.fruits = revised.fruits;
    if (revised.extras.length) flow.extras = revised.extras;
    if (revised.sauces.length) flow.sauces = revised.sauces;
    customerFlows.set(customerId, flow);
    return orderSummary(flow);
  }

  if (flow?.step === "size" && /^[1-4]$/.test(number)) {
    const sizes = {"1":"400 ml — R$ 12","2":"H1 — R$ 15","3":"H2 M — R$ 21","4":"H2 G — R$ 27"};
    flow.size = sizes[number];
    flow.step = "confirm";
    customerFlows.set(customerId, flow);
    return orderSummary(flow);
  }
  if (flow?.step === "payment") {
    if (number === "1" || number === "2") {
      flow.payment = number === "1" ? "Pix" : "Dinheiro";
      flow.step = "delivery";
      customerFlows.set(customerId, flow);
      return "Você prefere entrega ou retirada na loja? Escreva sua opção.";
    }
    return "Escolha 1 para Pix ou 2 para dinheiro.";
  }
  if (flow?.step === "delivery") {
    customerFlows.delete(customerId);
    return "Obrigado! 😊 Registrei suas escolhas e a preferência de pagamento (" + flow.payment + ") e recebimento (" + customerMessage.trim() + "). A equipe ainda precisa confirmar disponibilidade, endereço e valor final.";
  }

  const choice = text.replace(/\s+/g, "").replace(/[^\d]/g, "");
  if (choice === "1") {
    customerFlows.set(customerId, {step:"size"});
    return "📋 CARDÁPIO E TAMANHOS\n\n1️⃣ 400 ml — R$ 12\n2️⃣ H1 — R$ 15\n3️⃣ H2 M — R$ 21\n4️⃣ H2 G — R$ 27\n\nQual tamanho você quer? Responda de 1 a 4.\n\n📲 Se preferir, peça pelo cardápio digital: " + DIGITAL_MENU_URL;
  }
  if (choice === "2") {
    customerFlows.set(customerId, {step:"confirm"});
    return "😊 Pode escrever todos os adicionais, frutas e caldas juntos, em uma única mensagem. Eu organizo para você e mostro um resumo para confirmar.\n\n📲 Cardápio digital: " + DIGITAL_MENU_URL;
  }
  if (choice === "3") return "🕖 Nosso horário de atendimento é das 19h às 23h45. Será um prazer atender você! 😊";
  if (choice === "4") {
    customerFlows.set(customerId, {step:"size"});
    return "Vamos montar seu pedido! 😊 Você pode mandar tudo de uma vez, por exemplo: tamanho, frutas, acompanhamentos e caldas. Eu organizo e peço sua confirmação.\n\nPrimeiro, escolha o tamanho:\n1️⃣ 400 ml — R$ 12\n2️⃣ H1 — R$ 15\n3️⃣ H2 M — R$ 21\n4️⃣ H2 G — R$ 27\n\n📲 Ou peça diretamente: " + DIGITAL_MENU_URL;
  }

  if (["oi","ola","bom dia","boa tarde","boa noite","menu","começar","comecar"].some(v => text.includes(v))) {
    customerFlows.delete(customerId);
    return "Oi! 😊 Eu sou a Malú, atendente virtual da MP Esquina do Açaí!\n\nComo posso ajudar?\n1️⃣ Tamanhos, preços e cardápio\n2️⃣ Adicionais\n3️⃣ Horários de atendimento\n4️⃣ Fazer um pedido\n\n💡 Você pode escrever todos os itens que deseja de uma vez. Eu organizo e peço sua confirmação.\n\n📲 Cardápio digital: " + DIGITAL_MENU_URL;
  }
  if (["horario","horarios","abre","aberto","funciona","fecha"].some(v => text.includes(v))) return "🕖 Nosso horário é das 19h às 23h45. 😊";
  return "Pode me dizer tudo o que deseja no açaí em uma única mensagem, incluindo frutas, acompanhamentos e caldas. Eu organizo seu pedido e mostro para você confirmar. 😊\n\n📲 Cardápio digital: " + DIGITAL_MENU_URL;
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
