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

        // Mensagens enviadas manualmente pelo WhatsApp Business chegam como echoes.
        // A primeira resposta humana assume a conversa e pausa a Malú para esse cliente.
        if (change.field === "smb_message_echoes") {
          for (const echo of value.message_echoes || []) {
            const customerId = echo.to || echo.to_user_id;
            if (!customerId) continue;
            const manualText = String(echo.text?.body || "").trim().toLowerCase();
            if (["malu voltar", "malu liberar", "voltar malu"].includes(manualText)) {
              humanTakeover.delete(customerId);
              console.log("Atendimento automático liberado para um contato.");
            } else {
              humanTakeover.add(customerId);
              console.log("Atendimento assumido pela equipe; Malú pausada para um contato.");
            }
          }
        }

        for (const message of value.messages || []) {
          if (!message.from) continue;
          if (humanTakeover.has(message.from)) {
            console.log("Mensagem recebida durante atendimento humano; resposta automática pausada.");
            continue;
          }
          let answer;
          try {
            await refreshManualStoreStatus();
          } catch (statusError) {
            console.error("Não foi possível verificar se a loja está aberta:", statusError.message);
            await sendWhatsAppText(message.from, "No momento não consegui confirmar se a loja está aberta. Por segurança, não vou registrar pedidos agora. Tente novamente em alguns instantes. 💜");
            continue;
          }
          if (!manualStoreOpen) {
            customerFlows.delete(message.from);
            answer = "🌙 *A MP Esquina do Açaí está fechada no momento.* Não estamos recebendo nem confirmando pedidos agora. Quando a loja abrir, será um prazer atender você! 💜";
            await sendWhatsAppText(message.from, answer);
            closedNoticeSent.add(message.from);
            continue;
          }
          if (message.type === "text" && message.text?.body) {
            answer = await generateMaluReply(message.text.body, message.from);
          } else if (message.type === "interactive" && message.interactive?.button_reply?.id === "malu_confirm_order") {
            answer = await generateMaluReply("confirmar pedido", message.from);
          } else if (message.type === "interactive" && message.interactive?.button_reply?.id === "malu_edit_order") {
            answer = await generateMaluReply("editar pedido", message.from);
          } else if (message.type === "audio" && message.audio?.id) {
            try {
              const transcript = await transcribeWhatsAppAudio(message.audio.id, message.audio.mime_type);
              answer = await generateMaluReply(transcript, message.from);
            } catch (audioError) {
              console.error("Falha ao processar áudio:", audioError.message);
              answer = audioError.message === "OPENAI_API_KEY ausente"
                ? "Recebi seu áudio! 🎧 Para eu entender o que você falou, a transcrição ainda precisa ser ativada pela equipe. Por enquanto, pode escrever sua mensagem por aqui. 😊"
                : "Recebi seu áudio, mas não consegui entender dessa vez. Pode enviar novamente ou escrever sua mensagem? 😊";
            }
          } else {
            answer = "No momento consigo entender mensagens de texto e áudio. Envie uma mensagem escrita ou um áudio de voz. 😊";
          }
          // Fora do horário, avisa cada contato uma vez por período fechado.
          if (isStoreOpen()) {
            closedNoticeSent.delete(message.from);
          } else if (!closedNoticeSent.has(message.from)) {
            answer = closedStoreNotice() + answer;
            closedNoticeSent.add(message.from);
          }
          await sendWhatsAppText(message.from, answer);
        }
      }
    }
  } catch (error) {
    console.error("Erro ao processar webhook:", error.message);
  }
});

async function transcribeWhatsAppAudio(mediaId, mimeType = "audio/ogg") {
  const openAiKey = process.env.OPENAI_API_KEY;
  if (!openAiKey) throw new Error("OPENAI_API_KEY ausente");
  if (!WHATSAPP_TOKEN) throw new Error("Token do WhatsApp ausente");

  // Primeiro obtém da Meta a URL temporária do arquivo de áudio.
  const mediaResponse = await fetch(`https://graph.facebook.com/${API_VERSION}/${mediaId}`, {
    headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }
  });
  if (!mediaResponse.ok) {
    throw new Error(`Não foi possível localizar o áudio na Meta (${mediaResponse.status}).`);
  }
  const mediaInfo = await mediaResponse.json();
  if (!mediaInfo.url) throw new Error("A Meta não retornou o endereço do áudio.");

  // Depois baixa o áudio usando o token da conta do WhatsApp.
  const audioResponse = await fetch(mediaInfo.url, {
    headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }
  });
  if (!audioResponse.ok) {
    throw new Error(`Não foi possível baixar o áudio (${audioResponse.status}).`);
  }
  const audioBuffer = Buffer.from(await audioResponse.arrayBuffer());
  const safeMime = (mimeType || mediaInfo.mime_type || "audio/ogg").split(";")[0];
  const extension = safeMime.includes("mpeg") ? "mp3"
    : safeMime.includes("mp4") ? "m4a"
    : safeMime.includes("wav") ? "wav"
    : safeMime.includes("webm") ? "webm"
    : "ogg";

  // Envia o arquivo para transcrição. O texto segue para o mesmo organizador de pedidos.
  const form = new FormData();
  form.append("file", new Blob([audioBuffer], { type: safeMime }), `mensagem.${extension}`);
  form.append("model", "gpt-4o-mini-transcribe");
  form.append("language", "pt");
  const transcriptionResponse = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${openAiKey}` },
    body: form
  });
  if (!transcriptionResponse.ok) {
    const details = await transcriptionResponse.text();
    console.error("Erro da transcrição OpenAI:", details);
    throw new Error(`Serviço de transcrição indisponível (${transcriptionResponse.status}).`);
  }
  const transcription = await transcriptionResponse.json();
  if (!transcription.text?.trim()) throw new Error("O áudio não gerou texto.");
  return transcription.text.trim();
}

const customerFlows = new Map();
const closedNoticeSent = new Set();
const humanTakeover = new Set();
let manualStoreOpen = true;
const DIGITAL_MENU_URL = "https://mayconalp-tech.github.io/mp-esquina-do-acai/";
const MP_SUPABASE_URL = "https://lgsixztftreaxhydtnas.supabase.co";
const MP_SUPABASE_KEY = "sb_publishable_9oIbAxOosiGIbaPtZl8lLw_k2fgTCrX";

async function refreshManualStoreStatus() {
  const response = await fetch(MP_SUPABASE_URL + "/rest/v1/store_settings?id=eq.1&select=data", {
    headers: { apikey: MP_SUPABASE_KEY, Authorization: "Bearer " + MP_SUPABASE_KEY }
  });
  const responseText = await response.text();
  if (!response.ok) {
    console.error("Erro HTTP ao consultar status da loja no Supabase:", response.status, responseText);
    throw new Error("Supabase HTTP " + response.status + ": " + responseText.slice(0, 500));
  }
  let rows;
  try {
    rows = JSON.parse(responseText);
  } catch {
    throw new Error("O Supabase respondeu com conteúdo inválido ao consultar o status da loja.");
  }
  const settings = rows?.[0]?.data?.settings;
  if (!settings || typeof settings.storeOpen !== "boolean") {
    console.error("Status da loja ausente ou inválido no Supabase. Estrutura recebida:", JSON.stringify(rows).slice(0, 1000));
    throw new Error("Status da loja não encontrado em store_settings.id=1, no campo data.settings.storeOpen.");
  }
  manualStoreOpen = settings.storeOpen;
  return manualStoreOpen;
}
let deliverySettingsCache = null;
let deliverySettingsCachedAt = 0;
let menuOptionsCache = null;
let menuOptionsCachedAt = 0;

async function getDeliverySettings() {
  if (deliverySettingsCache && Date.now() - deliverySettingsCachedAt < 60000) return deliverySettingsCache;
  const response = await fetch(MP_SUPABASE_URL + "/rest/v1/store_settings?id=eq.1&select=data", {
    headers: { apikey: MP_SUPABASE_KEY, Authorization: "Bearer " + MP_SUPABASE_KEY }
  });
  if (!response.ok) throw new Error("Não consegui acessar as configurações de entrega da loja.");
  const rows = await response.json();
  const settings = rows?.[0]?.data?.settings || {};
  deliverySettingsCache = {
    origin: settings.deliveryOrigin || "Travessa Capitão Aurélio de Araújo, 554, Iputinga, Recife, PE, Brasil",
    band1: Number(settings.deliveryBand1 ?? 3),
    band3: Number(settings.deliveryBand3 ?? 6),
    band5: Number(settings.deliveryBand5 ?? 10),
    extraKm: Number(settings.deliveryExtraKm ?? 1.5),
    pixKey: String(settings.pix || "").trim()
  };
  deliverySettingsCachedAt = Date.now();
  return deliverySettingsCache;
}

async function getMenuOptions() {
  if (menuOptionsCache && Date.now() - menuOptionsCachedAt < 60000) return menuOptionsCache;
  const response = await fetch(MP_SUPABASE_URL + "/rest/v1/store_settings?id=eq.1&select=data", {headers:{apikey:MP_SUPABASE_KEY,Authorization:"Bearer "+MP_SUPABASE_KEY}});
  if (!response.ok) throw new Error("Não consegui carregar o cardápio.");
  const rows = await response.json(), configured = rows?.[0]?.data?.data || {};
  const defaults = {
    flavors:["Açaí","Cupuaçu","Ninho com Nutella","Chocomenta","Sensação","Morango com Ninho","Mousse de Limão","Graviola","Delícia de Abacaxi","Kinder Joe","Chocolate Belga","Ovomaltine","Nutella Trufada"],
    toppings:["Leite em pó","Granola","Paçoca","Amendoim","Confete","Gotas de chocolate","Leite condensado em pó"],
    fruits:["Banana","Morango","Kiwi","Uva"], sauces:["Chocolate","Morango","Leite condensado","Nutella"],
    sizes:["400 ml — R$ 12","H1 — R$ 15","H2 M — R$ 21","H2 G — R$ 27"]
  };
  const list = key => Array.isArray(configured[key]) && configured[key].length ? configured[key].map(x=>typeof x==="string"?x:x?.name||x?.id).filter(Boolean) : defaults[key];
  menuOptionsCache={flavors:list("flavors"),toppings:list("toppings"),fruits:list("fruits"),sauces:list("sauces"),sizes:list("sizes")};
  menuOptionsCachedAt=Date.now(); return menuOptionsCache;
}

function normalizeForMatch(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

function flavorMenuText(flavors) {
  return "SABORES DISPONÍVEIS:\n" + flavors.map((flavor, index) => (index + 1) + "️⃣ " + flavor).join("\n") +
    "\n\nEscolha pelo menos 1 sabor. Você pode escolher até 2 sabores.";
}

async function geocodeAddress(address) {
  const q = encodeURIComponent(address);
  const urls = [
    "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=br&q=" + q,
    "https://photon.komoot.io/api/?limit=1&lang=pt&q=" + q
  ];
  for (let i = 0; i < urls.length; i++) {
    try {
      const response = await fetch(urls[i], { headers: { "Accept-Language": "pt-BR", "User-Agent": "MP-Malu-WhatsApp/1.0" } });
      if (!response.ok) continue;
      const data = await response.json();
      if (i === 0 && data?.[0]) return [Number(data[0].lon), Number(data[0].lat)];
      const coordinates = data?.features?.[0]?.geometry?.coordinates;
      if (coordinates?.length === 2) return [Number(coordinates[0]), Number(coordinates[1])];
    } catch (error) {
      console.error("Falha ao localizar endereço:", error.message);
    }
  }
  throw new Error("Não encontrei esse endereço. Envie rua, número, bairro e Recife-PE para calcular a entrega.");
}

async function drivingDistanceKm(originText, destinationText) {
  const origin = await geocodeAddress(originText);
  const destination = await geocodeAddress(destinationText);
  const routes = [
    "https://router.project-osrm.org/route/v1/driving/",
    "https://routing.openstreetmap.de/routed-car/route/v1/driving/"
  ];
  for (const base of routes) {
    try {
      const response = await fetch(base + origin.join(",") + ";" + destination.join(",") + "?overview=false&alternatives=false");
      if (!response.ok) continue;
      const data = await response.json();
      if (data.code === "Ok" && data.routes?.[0]?.distance > 0) return data.routes[0].distance / 1000;
    } catch (error) {
      console.error("Falha ao calcular rota:", error.message);
    }
  }
  throw new Error("Não consegui calcular a rota de carro agora. Confira o endereço e tente novamente.");
}

function calculateDeliveryFee(km, settings) {
  if (km <= 1) return settings.band1;
  if (km <= 3) return settings.band3;
  if (km <= 5) return settings.band5;
  return settings.band5 + Math.ceil(km - 5) * settings.extraKm;
}

function moneyBRL(value) {
  return Number(value || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function isStoreOpen() {
  return manualStoreOpen;
}

function closedStoreNotice() {
  return isStoreOpen() ? "" :
    "🌙 *A MP Esquina do Açaí está fechada neste momento e não está atendendo agora.* Nosso horário de atendimento é das *19h às 23h45*. A Malú pode receber seu pedido antecipado por aqui, e a equipe poderá conferir e organizar tudo quando a loja abrir. 💜\n\n";
}


function parseOrderText(message, menu = {}) {
  const normalized=normalizeForMatch(message), result={fruits:[],extras:[],sauces:[],flavors:[],size:null};
  const match=(key,target)=>{for(const item of menu[key]||[]) if(normalized.includes(normalizeForMatch(item))&&!result[target].includes(item)) result[target].push(item);};
  match("flavors","flavors"); match("fruits","fruits"); match("sauces","sauces");
  // Sinônimos: a Malú registra o nome oficial que já existe no cardápio.
  const toppingAliases=[
    ["leite em po","leite ninho","leite ninho em po"],
    ["amendoim em po","amendoim e farinha"],
    ["amendoim xerem","amendoim quebradinho","xerem","amendoim quebrado"],
    ["m&m","mm"],
    ["chocoball","chocobol"]
  ];
  for(const item of menu.toppings||[]){
    const itemName=normalizeForMatch(item);
    const aliases=toppingAliases.find(group=>group.includes(itemName));
    const matched=normalized.includes(itemName)||(aliases&&aliases.some(alias=>normalized.includes(alias)));
    if(matched&&!result.extras.includes(item)) result.extras.push(item);
  }
  const sizes=[{re:/\b400\s*ml\b/,value:"400 ml — R$ 12"},{re:/\bh1\b/,value:"H1 — R$ 15"},{re:/\bh2\s*m\b/,value:"H2 M — R$ 21"},{re:/\bh2\s*g\b/,value:"H2 G — R$ 27"}];
  for(const item of sizes) if(item.re.test(normalized)) result.size=item.value;
  if(normalized.includes("calda de morango")) result.fruits=result.fruits.filter(x=>normalizeForMatch(x)!=="morango");
  return result;
}
function requestedUnavailableTopping(message, parsed) {
  const text=normalizeForMatch(message);
  return /\b(acompanhamento|acompanhamentos)\b/.test(text) && !(parsed.extras||[]).length;
}
function removeRequestedItems(message, flow, menu) {
  const normalized = normalizeForMatch(message);
  if (!/\b(retira|retirar|tira|tirar|remove|remover|exclui|excluir|sem|nao quero)\b/.test(normalized)) return [];
  const groups = [["flavors","flavors"],["fruits","fruits"],["toppings","extras"],["sauces","sauces"]];
  const removed = [];
  for (const [menuKey, flowKey] of groups) {
    const current = flow[flowKey] || [];
    const candidates = [...new Set([...current, ...(menu[menuKey] || [])])];
    const matches = candidates.filter(item => {
      const name = normalizeForMatch(item);
      return name && normalized.includes(name) && current.some(existing => normalizeForMatch(existing) === name);
    });
    if (matches.length) {
      flow[flowKey] = current.filter(item => !matches.some(match => normalizeForMatch(match) === normalizeForMatch(item)));
      removed.push(...matches);
    }
  }
  return removed;
}

function menuAvailabilityText(menu) {
  const show=items=>(items||[]).map((x,i)=>(i+1)+". "+x).join("\n")||"Consulte a equipe.";
  return "Não consegui identificar esse item no cardápio. 😊 Aqui estão as opções disponíveis:\n\n*ACOMPANHAMENTOS:*\n"+show(menu.toppings)+"\n\n*FRUTAS:*\n"+show(menu.fruits)+"\n\n*CALDAS:*\n"+show(menu.sauces)+"\n\n*TAMANHOS:*\n"+show(menu.sizes)+"\n\nEscolha uma opção pelo nome e eu atualizo seu pedido sem apagar os outros itens. 💜";
}
function looksLikeItemRequest(message){return /\b(acompanhamento|acompanhamentos|fruta|frutas|calda|caldas|tamanho|tamanhos|quero|coloca|colocar|adiciona|adicionar|acrescenta|acrescentar|faltou|mais)\b/.test(normalizeForMatch(message));}

function finalOrderSummary(flow) {
  const size = flow.size || "Tamanho não informado";
  const priceMatch = size.match(/R\$\s*(\d+)/);
  const itemPrice = priceMatch ? Number(priceMatch[1]) : null;
  const basePrice = itemPrice !== null ? moneyBRL(itemPrice) : "A confirmar";
  const deliveryFee = flow.receiving === "Entrega" ? Number(flow.deliveryFee) : 0;
  const total = itemPrice !== null ? moneyBRL(itemPrice + deliveryFee) : "A confirmar";
  const deliveryText = flow.receiving === "Entrega"
    ? moneyBRL(deliveryFee) + (flow.deliveryKm ? " (" + flow.deliveryKm.toFixed(2).replace(".", ",") + " km pela rota)" : "")
    : "R$ 0,00 (retirada no balcão)";
  const lines = [
    "🍇 *---MP ESQUINA DO AÇAÍ---*",
    "",
    "*ITENS:*",
    "1. 1x " + size.split(" — ")[0] + " ------ (" + (priceMatch ? moneyBRL(itemPrice) + " cada" : "valor a confirmar") + ")",
    "Sabores: " + (flow.flavors?.join(", ") || "Não informados"),
    "",
    "Acompanhamentos:",
    (flow.extras?.length ? flow.extras.join(", ") : "—"),
    "",
    "Frutas:",
    (flow.fruits?.length ? flow.fruits.join(", ") : "—"),
    "",
    "Caldas:",
    (flow.sauces?.length ? flow.sauces.join(", ") : "—"),
    "",
    "Adicionais: —",
    "",
    "*Valor dos itens:* " + basePrice,
    "*Valor da entrega:* " + deliveryText,
    "*TOTAL:* " + total,
    "*Pagamento:* " + (flow.payment || "Não informado"),
    "*Recebimento:* " + (flow.receiving || "Não informado"),
    ...(flow.address ? ["*Endereço:* " + flow.address] : []),
    "*Observações:* —"
  ];
  return closedStoreNotice() + lines.join("\n");
}

function printerOrderSummary(flow, customerId) {
  const size = flow.size || "Tamanho não informado";
  const priceMatch = size.match(/R\$\s*(\d+)/);
  const itemPrice = priceMatch ? Number(priceMatch[1]) : null;
  const deliveryFee = flow.receiving === "Entrega" ? Number(flow.deliveryFee || 0) : 0;
  const total = itemPrice !== null ? moneyBRL(itemPrice + deliveryFee) : "A confirmar";
  const lines = [
    "MP ESQUINA DO AÇAÍ",
    "==============================",
    "PEDIDO CONFIRMADO",
    "CLIENTE: Não informado",
    "TELEFONE: " + (customerId || "Não informado"),
    "------------------------------",
    "ITENS:",
    "1x " + size.split(" — ")[0] + " ........ " + (itemPrice !== null ? moneyBRL(itemPrice) : "A confirmar"),
    "SABORES: " + (flow.flavors?.join(", ") || "Não informados"),
    "FRUTAS: " + (flow.fruits?.join(", ") || "—"),
    "ACOMPANHAMENTOS: " + (flow.extras?.join(", ") || "—"),
    "CALDAS: " + (flow.sauces?.join(", ") || "—"),
    "------------------------------",
    "RECEBIMENTO: " + (flow.receiving || "Não informado"),
    ...(flow.address ? ["ENDEREÇO: " + flow.address] : []),
    "PAGAMENTO: " + (flow.payment || "Não informado"),
    "VALOR DOS ITENS: " + (itemPrice !== null ? moneyBRL(itemPrice) : "A confirmar"),
    "ENTREGA: " + moneyBRL(deliveryFee),
    "TOTAL: " + total,
    "OBSERVAÇÕES: —",
    "=============================="
  ];
  return lines.join("\n");
}

function orderSummary(flow) {
  return closedStoreNotice() + "🧾 *CONFIRA SEU PEDIDO:*\n" +
    "• Tamanho: " + (flow.size || "Ainda não escolhido") + "\n" +
    "• Sabores: " + (flow.flavors?.join(", ") || "Ainda não escolhidos") + "\n" +
    "• Frutas: " + (flow.fruits?.join(", ") || "Nenhuma informada") + "\n" +
    "• Acompanhamentos: " + (flow.extras?.join(", ") || "Nenhum informado") + "\n" +
    "• Caldas: " + (flow.sauces?.join(", ") || "Nenhuma informada") + "\n\n" +
    "Está faltando algum item? Pode escrever agora o que deseja acrescentar, por exemplo: *faltou banana e granola*. Vou adicionar ao pedido sem começar tudo de novo.\n\n" +
    "Se quiser corrigir algo, diga o que deseja mudar. Vou manter os outros itens escolhidos.\n\n" +
    "Se preferir, faça seu pedido pelo *cardápio digital*:\n" + DIGITAL_MENU_URL + "\n\n" +
    "😊";
}

async function generateMaluReply(customerMessage, customerId = "default") {
  const text = customerMessage.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  const flow = customerFlows.get(customerId);
  const number = text.replace(/[^\d]/g, "");
  let availableMenu;
  try { availableMenu=await getMenuOptions(); }
  catch(error){console.error("Falha ao carregar cardápio:",error.message);availableMenu={flavors:["Açaí","Cupuaçu","Ninho com Nutella","Chocomenta","Sensação","Morango com Ninho","Mousse de Limão","Graviola","Delícia de Abacaxi","Kinder Joe","Chocolate Belga","Ovomaltine","Nutella Trufada"],toppings:["Leite em pó","Granola","Paçoca","Amendoim","Confete","Gotas de chocolate","Leite condensado em pó"],fruits:["Banana","Morango","Kiwi","Uva"],sauces:["Chocolate","Morango","Leite condensado","Nutella"],sizes:["400 ml — R$ 12","H1 — R$ 15","H2 M — R$ 21","H2 G — R$ 27"]};}
  const availableFlavors=availableMenu.flavors;
  const parsed=parseOrderText(customerMessage,availableMenu);
  const hasIngredients = parsed.fruits.length || parsed.extras.length || parsed.sauces.length || parsed.flavors.length;

  if (text.includes("cardapio digital") || text.includes("link do cardapio") || text === "digital") {
    customerFlows.delete(customerId);
    return "📲 Faça seu pedido diretamente pelo cardápio digital:\n" + DIGITAL_MENU_URL + "\n\nSe preferir, continuo seu atendimento por aqui! 😊";
  }

  // Aceita pedidos completos ou enviados em várias mensagens, sempre acumulando os itens.
  // Na revisão final, deixa o tratamento específico de edição preservar pagamento e entrega.
  if ((hasIngredients || parsed.size) && flow?.step !== "final_confirm") {
    const next = flow || {};
    if (parsed.size) next.size = parsed.size;
    const mergeItems = (current, incoming) => [...new Set([...(current || []), ...(incoming || [])])];
    next.fruits = mergeItems(next.fruits, parsed.fruits);
    next.extras = mergeItems(next.extras, parsed.extras);
    next.sauces = mergeItems(next.sauces, parsed.sauces);
    next.flavors = mergeItems(next.flavors, parsed.flavors).slice(0, 2);
    next.step = !next.size ? "size" : (!next.flavors?.length ? "flavor" : "confirm");
    customerFlows.set(customerId, next);
    if (!next.size) {
      return "Estou juntando tudo que você está enviando. 💜 Até agora anotei:\n\n" + orderSummary(next) +
        "\n\nSó falta escolher o tamanho:\n1️⃣ 400 ml — R$ 12\n2️⃣ H1 — R$ 15\n3️⃣ H2 M — R$ 21\n4️⃣ H2 G — R$ 27\nResponda de 1 a 4.";
    }
    if (!next.flavors?.length) {
      return "Anotei os itens que você enviou! 💜 Para continuar, escolha pelo menos um sabor.\n\n" + flavorMenuText(availableFlavors) + "\n\n" + orderSummary(next);
    }
    return "Anotei e juntei essa parte ao que você já tinha enviado. 💜\n\n" + orderSummary(next);
  }

  if (flow?.step === "flavor") {
    const selected = parsed.flavors;
    if (!selected.length) {
      return "Ainda falta escolher pelo menos um sabor. 💜\n\n" + flavorMenuText(availableFlavors) +
        "\n\nDigite o nome de 1 ou 2 sabores, ou escolha pelo cardápio digital: " + DIGITAL_MENU_URL;
    }
    flow.flavors = selected.slice(0, 2);
    flow.step = "confirm";
    customerFlows.set(customerId, flow);
    return orderSummary(flow);
  }

  if (flow?.step === "confirm") {
    if (["sim", "confirmo", "esta certo", "tudo certo", "isso"].some(v => text === v || text.includes(v))) {
      flow.step = "payment";
      customerFlows.set(customerId, flow);
      return "Pedido conferido! 💜 Como deseja pagar?\n1️⃣ Pix\n2️⃣ Dinheiro\n3️⃣ Cartão\n\nResponda com 1, 2 ou 3. A equipe fará a conferência final do pedido.";
    }
    if (["nao", "não", "cancela", "cancelar"].includes(text)) {
      return "Sem problema! 😊 Você pode escrever o que deseja alterar no pedido ou escolher o cardápio digital:\n" + DIGITAL_MENU_URL;
    }
    const revised = parseOrderText(customerMessage, availableMenu);
    if (revised.size) flow.size = revised.size;
    if (revised.flavors.length) flow.flavors = revised.flavors.slice(0, 2);
    if (revised.fruits.length) flow.fruits = revised.fruits;
    if (revised.extras.length) flow.extras = revised.extras;
    if (revised.sauces.length) flow.sauces = revised.sauces;
    if (!flow.flavors?.length) {
      flow.step = "flavor";
      customerFlows.set(customerId, flow);
      return "Antes de confirmar, preciso que escolha pelo menos um sabor.\n\n" + flavorMenuText(availableFlavors);
    }
    customerFlows.set(customerId, flow);
    return orderSummary(flow);
  }

  if (flow?.step === "size" && /^[1-4]$/.test(number)) {
    const sizes = {"1":"400 ml — R$ 12","2":"H1 — R$ 15","3":"H2 M — R$ 21","4":"H2 G — R$ 27"};
    flow.size = sizes[number];
    flow.step = flow.flavors?.length ? "confirm" : "flavor";
    customerFlows.set(customerId, flow);
    if (!flow.flavors?.length) {
      return "Tamanho escolhido! 💜 Agora é obrigatório escolher o sabor.\n\n" +
        flavorMenuText(availableFlavors) + "\n\nVocê pode escolher até 2 sabores.";
    }
    return orderSummary(flow);
  }
  if (flow?.step === "payment") {
    if (number === "1" || number === "2" || number === "3") {
      flow.payment = number === "1" ? "Pix" : number === "2" ? "Dinheiro" : "Cartão";
      flow.step = "delivery";
      customerFlows.set(customerId, flow);
      let pixMessage = "";
      if (flow.payment === "Pix") {
        try {
          const settings = await getDeliverySettings();
          pixMessage = settings.pixKey
            ? "CHAVE PIX DA LOJA: " + settings.pixKey + "\nFaça o pagamento depois de conferir o total final. A equipe confirmará o recebimento na conta.\n\n"
            : "A chave Pix da loja ainda não está cadastrada nas configurações. Confirme a chave com a equipe antes de pagar.\n\n";
        } catch (error) {
          console.error("Não foi possível carregar a chave Pix:", error.message);
          pixMessage = "Não consegui carregar a chave Pix agora. Confirme a chave com a equipe antes de pagar.\n\n";
        }
      }
      return pixMessage + "Como deseja receber?\n1️⃣ Retirada no balcão\n2️⃣ Entrega\n\nResponda 1 ou 2.";
    }
    return "Escolha uma opção de pagamento:\n1️⃣ Pix\n2️⃣ Dinheiro\n3️⃣ Cartão.";
  }
  if (flow?.step === "delivery") {
    if (number !== "1" && number !== "2") {
      return "Escolha como deseja receber:\n1️⃣ Retirada no balcão\n2️⃣ Entrega.";
    }
    flow.receiving = number === "1" ? "Retirada no balcão" : "Entrega";
    if (number === "2") {
      flow.step = "delivery_address";
      customerFlows.set(customerId, flow);
      return "📍 Para calcular a taxa certinha, envie seu endereço completo com rua, número, bairro e cidade. A distância será calculada pela rota de carro a partir da loja.";
    }
    flow.deliveryFee = 0;
    flow.deliveryKm = 0;
    flow.step = "final_confirm";
    customerFlows.set(customerId, flow);
    return finalOrderSummary(flow) + "\n\n" +
      (isStoreOpen()
        ? "Se estiver tudo correto, escolha *Confirmar pedido* ou *Editar pedido*. 💜\n[[MALU_CONFIRM_BUTTON]]"
        : "Este é um pedido antecipado. A equipe vai conferir e organizar para preparar assim que a loja abrir às 19h. Se estiver tudo correto, escolha *Confirmar pedido* ou *Editar pedido*. 💜\n[[MALU_CONFIRM_BUTTON]]");
  }

  if (flow?.step === "delivery_address") {
    const address = customerMessage.trim();
    if (address.length < 8) return "Pode enviar o endereço completo, com rua, número, bairro e cidade? Preciso desses dados para calcular a rota.";
    try {
      const settings = await getDeliverySettings();
      const destination = /(recife|pernambuco|\bpe\b)/i.test(address) ? address : address + ", Recife, Pernambuco, Brasil";
      const km = await drivingDistanceKm(settings.origin, destination);
      flow.address = address;
      flow.deliveryKm = km;
      flow.deliveryFee = calculateDeliveryFee(km, settings);
      flow.step = "final_confirm";
      customerFlows.set(customerId, flow);
      return finalOrderSummary(flow) + "\n\nConfira endereço, taxa e total. Se estiver tudo correto, toque no botão abaixo para confirmar seu pedido. 💜\n[[MALU_CONFIRM_BUTTON]]";
    } catch (error) {
      console.error("Erro no cálculo da entrega:", error.message);
      return error.message + "\n\nEnvie o endereço novamente para eu tentar calcular.";
    }
  }

  if (flow?.step === "final_confirm") {
    if (text === "confirmar pedido") {
      customerFlows.delete(customerId);
      const closedMessage = isStoreOpen()
        ? "A equipe fará a conferência final do pedido."
        : "Este é um PEDIDO ANTECIPADO. A equipe poderá conferir e organizar a preparação quando a loja abrir, às 19h.";
      return "PEDIDO CONFIRMADO!\n\n" + finalOrderSummary(flow) + "\n\n" + closedMessage + "\n\nObrigado por pedir na MP Esquina do Açaí! 💜";
    }

    if (text === "editar pedido" || text === "editar") {
      return "Claro! 😊 Seu pedido continua salvo aqui. Diga o que faltou ou o que deseja corrigir, por exemplo: *acrescentar banana e granola*. Não precisa começar novamente. 💜";
    }

    // Primeiro processa pedidos explícitos para retirar itens.
    const removedItems = removeRequestedItems(customerMessage, flow, availableMenu);
    if (removedItems.length) {
      customerFlows.set(customerId, flow);
      return "Prontinho! 💜 Retirei do pedido: " + removedItems.join(", ") + ".\n\n" +
        finalOrderSummary(flow) +
        "\n\nSe estiver tudo certo, toque em *Confirmar pedido*. Se quiser retirar ou acrescentar mais alguma coisa, é só escrever. 💜\n[[MALU_CONFIRM_BUTTON]]";
    }

    // Acrescenta os novos itens ao pedido atual, sem apagar o que já foi escolhido.
    const additions = parseOrderText(customerMessage, availableMenu);
    const hasChanges = Boolean(additions.size || additions.flavors.length || additions.fruits.length || additions.extras.length || additions.sauces.length);
    if (hasChanges) {
      if (additions.size) flow.size = additions.size;
      flow.flavors = [...new Set([...(flow.flavors || []), ...additions.flavors])].slice(0, 2);
      flow.fruits = [...new Set([...(flow.fruits || []), ...additions.fruits])];
      flow.extras = [...new Set([...(flow.extras || []), ...additions.extras])];
      flow.sauces = [...new Set([...(flow.sauces || []), ...additions.sauces])];
      customerFlows.set(customerId, flow);
      return "Prontinho! 💜 Atualizei seu pedido e mantive os itens anteriores.\n\n" +
        finalOrderSummary(flow) +
        "\n\nSe estiver tudo certo, toque em *Confirmar pedido*. Se faltar algo, escreva aqui ou toque em *Editar pedido*. 💜\n[[MALU_CONFIRM_BUTTON]]";
    }

    if (requestedUnavailableTopping(customerMessage, additions)) return "Desculpa! 😊 Esse acompanhamento não temos no nosso cardápio. 💜\n\nOs acompanhamentos disponíveis são: " + availableMenu.toppings.join(", ") + ".";
    if (!hasChanges && looksLikeItemRequest(customerMessage)) return menuAvailabilityText(availableMenu);

    // Permite mudar de entrega para retirada antes de confirmar.
    if (/\b(retirar|retirada|buscar|busco|pegar|balcao|loja)\b/.test(text)) {
      flow.receiving = "Retirada no balcão";
      flow.address = "";
      flow.deliveryFee = 0;
      flow.deliveryKm = 0;
      customerFlows.set(customerId, flow);
      return "Sem problema! 😊 Alterei para *retirada no balcão*, sem taxa de entrega.\n\n" +
        finalOrderSummary(flow) +
        "\n\nSe estiver tudo certo, escolha *Confirmar pedido*. Para corrigir ou acrescentar itens, toque em *Editar pedido* ou escreva aqui. 💜\n[[MALU_CONFIRM_BUTTON]]";
    }

    // Permite voltar para entrega e calcular novamente.
    if (/\b(entrega|entregar|delivery)\b/.test(text)) {
      flow.receiving = "Entrega";
      flow.address = "";
      flow.deliveryFee = null;
      flow.deliveryKm = null;
      flow.step = "delivery_address";
      customerFlows.set(customerId, flow);
      return "Tudo bem! 😊 Vamos voltar para *entrega*. Envie o endereço completo com rua, número, bairro e cidade para eu calcular novamente a taxa.";
    }

    if (/\b(nao|alterar|mudar|corrigir|trocar)\b/.test(text)) {
      return "Sem problema! 😊 O que deseja alterar? Pode escrever, por exemplo: *quero retirar na loja*, *quero entrega* ou diga qual item deseja mudar. Ainda não confirmei o pedido.";
    }

    return "Seu pedido está aguardando confirmação. 😊 Toque em *Editar pedido* para acrescentar ou corrigir itens, ou em *Confirmar pedido* quando estiver tudo certo. O pedido ainda não foi confirmado.";
  }

  if (requestedUnavailableTopping(customerMessage, parsed)) return "Desculpa! 😊 Esse acompanhamento não temos no nosso cardápio. 💜\n\nOs acompanhamentos disponíveis são: " + availableMenu.toppings.join(", ") + ".";
  if (!hasIngredients && !parsed.size && looksLikeItemRequest(customerMessage)) return menuAvailabilityText(availableMenu);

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
    return "Oi! 😊 Eu sou a Malú, a nova atendente da MP Esquina do Açaí. 💜\n\nComo posso ajudar?\n1️⃣ Tamanhos, preços e cardápio\n2️⃣ Adicionais\n3️⃣ Horários de atendimento\n4️⃣ Fazer um pedido\n\n💡 Você pode escrever todos os itens que deseja de uma vez. Eu organizo e peço sua confirmação.\n\n📲 Cardápio digital: " + DIGITAL_MENU_URL;
  }
  if (["horario","horarios","abre","aberto","funciona","fecha"].some(v => text.includes(v))) return "🕖 Nosso horário é das 19h às 23h45. 😊";
  return "Pode me dizer tudo o que deseja no açaí em uma única mensagem, incluindo frutas, acompanhamentos e caldas. Eu organizo seu pedido e mostro para você confirmar. 😊\n\n📲 Cardápio digital: " + DIGITAL_MENU_URL;
}
async function sendWhatsAppText(to, body) {
  const wantsConfirmButton = body.includes("[[MALU_CONFIRM_BUTTON]]");
  const cleanBody = body.replace("\n[[MALU_CONFIRM_BUTTON]]", "").replace("[[MALU_CONFIRM_BUTTON]]", "");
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
        ...(wantsConfirmButton ? {
          type: "interactive",
          interactive: {
            type: "button",
            body: { text: cleanBody },
            action: {
              buttons: [{
                type: "reply",
                reply: { id: "malu_confirm_order", title: "Confirmar pedido" }
              }, {
                type: "reply",
                reply: { id: "malu_edit_order", title: "Editar pedido" }
              }]
            }
          }
        } : {
          type: "text",
          text: { preview_url: false, body: cleanBody }
        })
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
