// Integração com a Evolution API (substitui o Baileys + pasta auth_info).
// Expõe um objeto "sock" com sendMessage(jid, { text }) igual ao usado no index.js.
const EVOLUTION_API_URL = (process.env.EVOLUTION_API_URL || '').replace(/\/+$/, '');
const EVOLUTION_API_KEY = process.env.EVOLUTION_API_KEY || '';
const EVOLUTION_INSTANCE = process.env.EVOLUTION_INSTANCE || '';

async function chamar(metodo, caminho, corpo) {
    const resp = await fetch(`${EVOLUTION_API_URL}${caminho}`, {
        method: metodo,
        headers: { 'Content-Type': 'application/json', apikey: EVOLUTION_API_KEY },
        body: corpo ? JSON.stringify(corpo) : undefined
    });
    const texto = await resp.text();
    if (!resp.ok) throw new Error(`Evolution API ${resp.status}: ${texto.slice(0, 300)}`);
    try { return JSON.parse(texto); } catch { return texto; }
}

const sock = {
    async sendMessage(jid, conteudo) {
        if (conteudo && typeof conteudo.text === 'string') {
            return chamar('POST', `/message/sendText/${encodeURIComponent(EVOLUTION_INSTANCE)}`, {
                number: jid,
                text: conteudo.text
            });
        }
        throw new Error('Tipo de mensagem não suportado');
    }
};

function configurado() {
    return Boolean(EVOLUTION_API_URL && EVOLUTION_API_KEY && EVOLUTION_INSTANCE);
}

// Regista o webhook da instância para receber MESSAGES_UPSERT neste serviço.
async function registarWebhook(urlWebhook) {
    return chamar('POST', `/webhook/set/${encodeURIComponent(EVOLUTION_INSTANCE)}`, {
        webhook: {
            enabled: true,
            url: urlWebhook,
            byEvents: false,
            base64: false,
            events: ['MESSAGES_UPSERT', 'CONNECTION_UPDATE']
        }
    });
}

// Cria a instância se ainda não existir (não toca em instâncias existentes).
async function garantirInstancia() {
    const lista = await listarInstancias();
    if (lista.some((i) => i.nome === EVOLUTION_INSTANCE)) return false;
    await chamar('POST', '/instance/create', {
        instanceName: EVOLUTION_INSTANCE,
        integration: 'WHATSAPP-BAILEYS',
        qrcode: true
    });
    return true;
}

// QR code (base64) ou código de pareamento (se "numero" for indicado) para ligar o WhatsApp.
async function ligarInstancia(numero) {
    const q = numero ? `?number=${encodeURIComponent(numero)}` : '';
    return chamar('GET', `/instance/connect/${encodeURIComponent(EVOLUTION_INSTANCE)}${q}`);
}

async function webhookAtual() {
    return chamar('GET', `/webhook/find/${encodeURIComponent(EVOLUTION_INSTANCE)}`);
}

// Lista nomes das instâncias (apenas nomes/estado) para ajudar a configurar EVOLUTION_INSTANCE.
async function listarInstancias() {
    const lista = await chamar('GET', '/instance/fetchInstances');
    return (Array.isArray(lista) ? lista : []).map((i) => ({
        nome: i.name || i.instanceName || i.instance?.instanceName,
        estado: i.connectionStatus || i.instance?.status,
        numero: i.ownerJid || i.number || null
    }));
}

async function estadoConexao() {
    return chamar('GET', `/instance/connectionState/${encodeURIComponent(EVOLUTION_INSTANCE)}`);
}

module.exports = { sock, configurado, registarWebhook, garantirInstancia, ligarInstancia, webhookAtual, listarInstancias, estadoConexao, EVOLUTION_INSTANCE };
