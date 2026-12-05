const express = require('express');
const { db: supabase, garantirEsquema, verificarMacrodroidApi } = require('./db');
const evolution = require('./evolution');

// Conexão com o Postgres do Railway (camada compatível em ./db.js, mantém a API usada abaixo)

const app = express();
app.use(express.json());

// ==========================================
// CONFIGURAÇÃO DAS FILAS (Mãe + 9 Filas Filhas)
// ==========================================
const TABELAS_FILA_SMS = [
    'fila_sms',   // Dispositivo 1 (Fila Mãe - Sempre ativa)
    'fila_sms_1', // Dispositivo 2
    'fila_sms_2', // Dispositivo 3
    'fila_sms_3', // Dispositivo 4
    'fila_sms_4', // Dispositivo 5
    'fila_sms_5', // Dispositivo 6
    'fila_sms_6', // Dispositivo 7
    'fila_sms_7', // Dispositivo 8
    'fila_sms_8', // Dispositivo 9
    'fila_sms_9'  // Dispositivo 10
];

// Mapeamento Fila -> Nome do Dispositivo
const MAPA_DISPOSITIVOS = {
    fila_sms: 'Dispositivo 1',
    fila_sms_1: 'Dispositivo 2',
    fila_sms_2: 'Dispositivo 3',
    fila_sms_3: 'Dispositivo 4',
    fila_sms_4: 'Dispositivo 5',
    fila_sms_5: 'Dispositivo 6',
    fila_sms_6: 'Dispositivo 7',
    fila_sms_7: 'Dispositivo 8',
    fila_sms_8: 'Dispositivo 9',
    fila_sms_9: 'Dispositivo 10'
};

// O seu número pessoal/do agente (que deve ser ignorado como destino de megas)
const MEU_NUMERO_VODACOM = '856597911';
const NUMERO_SUPORTE = '+258 85 867 4827';

// Tempo de espera após entrada na tabela sms_entrada (5 segundos)
const ESPERA_SMS_ENTRADA_MS = 5000;

// Estado global de ativação das filas filhas
const estadoFilas = {
    fila_sms_1: false,
    fila_sms_2: false,
    fila_sms_3: false,
    fila_sms_4: false,
    fila_sms_5: false,
    fila_sms_6: false,
    fila_sms_7: false,
    fila_sms_8: false,
    fila_sms_9: false
};

// Estado interativo do comando .addnr no WhatsApp (por utilizador)
const sessoesAddNr = new Map();
const TEMPO_EXPIRACAO_SESSAO_MS = 2 * 60 * 1000; // 2 minutos

function dormir(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizarNumeroMZ(numero) {
    const digitos = String(numero || '').replace(/\D/g, '');
    if (digitos.startsWith('258') && digitos.length === 12) {
        return digitos.slice(3);
    }
    return digitos;
}

function telefoneValidoParaSMS(numero) {
    const limpo = normalizarNumeroMZ(numero);
    return /^8[4567]\d{7}$/.test(limpo) ? limpo : null;
}

async function enviarSmsCliente(destino, mensagem) {
    const tel = telefoneValidoParaSMS(destino);
    if (!tel || !mensagem) return;

    const { error } = await supabase.from('sms_saida').insert([{
        telefone: String(tel),
        mensagem: String(mensagem),
        status: 'pendente'
    }]);

    if (error) {
        console.log(`❌ [SMS_SAIDA] Erro ao agendar SMS para ${tel}:`, error.message);
    } else {
        console.log(`📨 [SMS_SAIDA] Mensagem agendada para ${tel}.`);
    }
}

function extrairReferencia(texto) {
    const matchIdTransacao = texto.match(/ID\s+(?:da\s+)?transa[cç][aã]o[:\s]+([A-Z0-9.]+)/i);
    if (matchIdTransacao) {
        return matchIdTransacao[1].replace(/\.$/, '').trim();
    }

    const matchConfirmado = texto.match(/\bConfirmado\s+([A-Z0-9.]+)/i);
    if (matchConfirmado) {
        return matchConfirmado[1].replace(/\.$/, '').trim();
    }

    const matchRef = texto.match(/(ID Trans|Transacao|Transação|Ref)[:\s]+([A-Z0-9.]+)/i);
    if (matchRef) {
        return matchRef[2].replace(/\.$/, '').trim();
    }

    return "NAO_ENCONTRADA";
}

function normalizarValorNumerico(valorBruto) {
    if (valorBruto === null || valorBruto === undefined) return null;
    const match = String(valorBruto).match(/(\d+(?:[.,]\d+)?)/);
    if (!match) return null;
    const numero = parseFloat(match[1].replace(',', '.'));
    return Number.isNaN(numero) ? null : numero.toString();
}

function extrairValorMT(texto) {
    const matchValor = texto.match(/(\d+([.,]\d+)?)\s*MT/i);
    if (matchValor) {
        return normalizarValorNumerico(matchValor[1]) || '0';
    }
    return '0';
}

function extrairDestinoComprovativo(texto, meuNumero) {
    // 1. Tenta explicitamente em "conteudo: 84/85..."
    const matchConteudo = texto.match(/conteudo[:\s]+(258)?(8[45]\d{7})/i);
    if (matchConteudo) {
        const num = normalizarNumeroMZ(matchConteudo[2]);
        if (num && num !== meuNumero) return num;
    }

    // 2. Procura números de 9 dígitos (com ou sem 258) no texto / linhas
    const candidatos = [];
    const regexNums = /(?:258)?(8[4567]\d{7})/g;
    let m;
    while ((m = regexNums.exec(texto)) !== null) {
        const normalizado = normalizarNumeroMZ(m[1]);
        if (normalizado) candidatos.push(normalizado);
    }

    // Prioriza números Vodacom (84/85) que não sejam o número do agente
    const vodacomValidos = candidatos.filter(n => /^8[45]\d{7}$/.test(n) && n !== meuNumero);
    if (vodacomValidos.length > 0) {
        return vodacomValidos[vodacomValidos.length - 1];
    }

    return null;
}

async function processarPedidoValidado({
    itemId,
    referencia,
    valorConfirmado,
    clientePagador,
    numeroDestinatario,
    viaAutoEnvio = false,
    calarSemNumero = false
}) {
    if (!numeroDestinatario || !/^8[45]\d{7}$/.test(numeroDestinatario) || numeroDestinatario === MEU_NUMERO_VODACOM) {
        await supabase.from('sms_entrada').update({
            status: 'rejeitado_sem_vodacom',
            referencia,
            valor: String(valorConfirmado)
        }).eq('id', itemId);

        if (!calarSemNumero) {
            await enviarSmsCliente(
                clientePagador,
                'Nao foi identificado um numero Vodacom valido para receber os megas. Envie o comprovativo com o numero de destino (ex: 84/85xxxxxxx).'
            );
        }
        return false;
    }

    if (referencia === "NAO_ENCONTRADA") {
        await supabase.from('sms_entrada').update({
            status: 'rejeitado_sem_ref',
            valor: String(valorConfirmado)
        }).eq('id', itemId);

        await enviarSmsCliente(
            clientePagador,
            'Comprovativo invalido ou sem referencia identificada. Verifique a mensagem e tente novamente.'
        );
        return false;
    }

    const { data: jaUsado } = await supabase
        .from('memoria_aguardando')
        .select('*')
        .eq('referencia', referencia)
        .maybeSingle();

    if (jaUsado) {
        await supabase.from('sms_entrada').update({
            status: 'duplicado',
            referencia,
            valor: String(valorConfirmado)
        }).eq('id', itemId);

        await enviarSmsCliente(
            clientePagador,
            `Este comprovativo (Ref: ${referencia}) ja foi utilizado anteriormente.`
        );
        return false;
    }

    const { data: transacaoReal } = await supabase
        .from('transecoes_pendentes')
        .select('*')
        .eq('referencia', referencia)
        .maybeSingle();

    if (!transacaoReal) {
        await supabase.from('sms_entrada').update({
            status: 'nao_encontrado',
            referencia,
            valor: String(valorConfirmado)
        }).eq('id', itemId);

        await enviarSmsCliente(
            clientePagador,
            `Comprovativo invalido ou transacao (Ref: ${referencia}) nao encontrada no sistema.`
        );
        return false;
    }

    // Prioriza sempre o valor real guardado em transecoes_pendentes para evitar edição fraudulenta no texto
    const valorGuardado = normalizarValorNumerico(transacaoReal.valor);
    const valorFinal = valorGuardado !== null ? valorGuardado : valorConfirmado;

    const { data: preco } = await supabase
        .from('tabela_precos')
        .select('megas')
        .eq('valor', valorFinal)
        .maybeSingle();

    if (!preco || !preco.megas) {
        await supabase.from('sms_entrada').update({
            status: 'valor_nao_corresponde',
            referencia,
            valor: String(valorFinal)
        }).eq('id', itemId);

        await enviarSmsCliente(
            clientePagador,
            `O valor que enviaste (${valorFinal}MT) nao corresponde na nossa tabela. Entre em contato com o suporte: ${NUMERO_SUPORTE}.`
        );
        return false;
    }

    const pacoteMegas = preco.megas;

    await supabase.from('sms_entrada').update({
        status: 'processado',
        referencia,
        valor: String(valorFinal)
    }).eq('id', itemId);

    await supabase.from('sms_macro').insert([{
        referencia,
        valor: valorFinal,
        sender: String(clientePagador)
    }]);

    await supabase.from('memoria_aguardando').insert([{
        sender: String(clientePagador),
        valor: valorFinal,
        referencia
    }]);

    await supabase.from('transecoes_pendentes').update({ status: 'concluido' }).eq('id', transacaoReal.id);

    await inserirNaFilaSMS({
        telefone: numeroDestinatario,
        pacote: pacoteMegas,
        status: 'pendente',
        sender: String(clientePagador),
        referencia: referencia
    });

    // SMS enviado para o cliente que pagou
    await enviarSmsCliente(
        clientePagador,
        'Pedido Recebido! Aguarde uns instantes enquanto o sistema processa o seu pedido!'
    );

    // Notificação no grupo WhatsApp
    if (globalSock) {
        const etiquetaAuto = viaAutoEnvio ? ' ⚡ *(Auto-Envio)*' : '';
        const msgGrupo = `✅ *Pedido Recebido!*${etiquetaAuto}\n\n💰 *Referência:* ${referencia}\n📊 *Megas:* ${pacoteMegas}\n📱 *Número:* ${numeroDestinatario}\n\n_⏳Processando... Aguarde enquanto o Sistema executa a transferência_`;
        await globalSock.sendMessage(GRUPO_AUTORIZADO, { text: msgGrupo });
    }

    return true;
}

let indiceUltimaFilaSMS = 0;

// Lógica de rotação cíclica: Mãe ➔ Filas Ativas ➔ Mãe
async function obterProximaTabelaFilaSMS() {
    let tabelasAtivas = ['fila_sms'];
    for (let i = 1; i <= 9; i++) {
        let nomeFila = `fila_sms_${i}`;
        if (estadoFilas[nomeFila]) {
            tabelasAtivas.push(nomeFila);
        }
    }

    indiceUltimaFilaSMS = indiceUltimaFilaSMS % tabelasAtivas.length;
    let tabelaEscolhida = tabelasAtivas[indiceUltimaFilaSMS];
    indiceUltimaFilaSMS = (indiceUltimaFilaSMS + 1) % tabelasAtivas.length;

    return tabelaEscolhida;
}

async function inserirNaFilaSMS(dadosPedido) {
    const tabelaDestino = await obterProximaTabelaFilaSMS();
    const { error } = await supabase.from(tabelaDestino).insert([dadosPedido]);
    if (error) {
        console.log(`❌ [FILA] Erro ao inserir na tabela ${tabelaDestino}:`, error.message);
    } else {
        console.log(`✅ [FILA] Pedido direcionado com sucesso em ordem para: ${tabelaDestino} (${MAPA_DISPOSITIVOS[tabelaDestino]})`);
    }
    return tabelaDestino;
}

// ==========================================
// 1. ROTA DE INGESTÃO (Recebe do MacroDroid)
// ==========================================
app.post('/sms-recebido', async (req, res) => {
    console.log("\n--------------------------------------------------");
    console.log("📥 [TERMINAL] Requisição POST recebida em /sms-recebido!");
    console.log("📦 [TERMINAL] Dados crus recebidos:", req.body);

    try {
        const sender = req.body.sender || req.body.telefone || req.body.from;
        const mensagem = req.body.mensagem || req.body.text || req.body.body;

        if (!sender || !mensagem) {
            console.log("⚠️ [TERMINAL] ERRO: Sender ou mensagem em falta no corpo do pedido!");
            return res.status(400).json({ erro: 'Sender e mensagem obrigatórios' });
        }

        const { error } = await supabase.from('sms_entrada').insert([{
            sender: String(sender),
            receber: String(mensagem),
            referencia: 'PENDENTE',
            valor: '0',
            status: 'pendente'
        }]);

        if (error) {
            console.log("❌ [TERMINAL] Erro ao guardar SMS bruto no Supabase:", error.message);
            return res.status(500).json({ erro: error.message });
        }

        console.log(`✅ [TERMINAL] SMS bruto de [${sender}] guardado na tabela 'sms_entrada' com sucesso!`);
        return res.json({ status: 'sucesso', mensagem: 'SMS guardado para processamento' });

    } catch (err) {
        console.log("❌ [TERMINAL] Erro crítico na rota /sms-recebido:", err.message);
        return res.status(500).json({ erro: err.message });
    }
});

// Referência global do socket do WhatsApp para envio direto de mensagens para o grupo
let globalSock = null;
const GRUPO_AUTORIZADO = '120363430210835977@g.us';

// ==========================================
// 2. O ROBÔ PROCESSADOR (Background Worker)
// ==========================================
function iniciarRoboProcessamentoSMS() {
    setInterval(async () => {
        try {
            const { data: pendentes, error } = await supabase
                .from('sms_entrada')
                .select('*')
                .eq('status', 'pendente')
                .limit(1);

            if (!error && pendentes && pendentes.length > 0) {
                const item = pendentes[0];

                // Se existir created_at, aguarda até completar 5 segundos desde a entrada
                if (item.created_at) {
                    const tempoDecorrido = Date.now() - new Date(item.created_at).getTime();
                    if (tempoDecorrido < ESPERA_SMS_ENTRADA_MS) {
                        await dormir(ESPERA_SMS_ENTRADA_MS - tempoDecorrido);
                    }
                }

                // Bloqueio atômico imediato para evitar duplicações
                const { data: bloqueado } = await supabase
                    .from('sms_entrada')
                    .update({ status: 'processando' })
                    .eq('id', item.id)
                    .eq('status', 'pendente')
                    .select();

                if (!bloqueado || bloqueado.length === 0) return;

                // Garante pelo menos 5 segundos após a entrada mesmo que a tabela não tenha created_at
                if (!item.created_at) {
                    await dormir(ESPERA_SMS_ENTRADA_MS);
                }

                const texto = String(item.receber || '').trim();
                const textoLower = texto.toLowerCase();
                const sender = normalizarNumeroMZ(item.sender) || String(item.sender);

                if (textoLower === 'tabela' || textoLower === 'pagamento') {
                    const { data: cmdData } = await supabase
                        .from('comandos_customizados')
                        .select('resposta')
                        .eq('comando', textoLower)
                        .maybeSingle();

                    if (cmdData && cmdData.resposta) {
                        await enviarSmsCliente(sender, cmdData.resposta);
                    }

                    await supabase.from('sms_entrada').update({ status: 'respondido' }).eq('id', item.id);
                    return;
                }

                const ehComprovativoEnviado = textoLower.includes("confirmado") ||
                                              textoLower.includes("transacao") ||
                                              textoLower.includes("transação") ||
                                              textoLower.includes("ref") ||
                                              textoLower.includes("transferiste");

                const ehRecebimentoDireto = textoLower.includes("recebeu") ||
                                              textoLower.includes("recebeste") ||
                                              textoLower.includes("id trans");

                if (texto.length < 10 || (!ehComprovativoEnviado && !ehRecebimentoDireto)) {
                    await supabase.from('sms_entrada').update({ status: 'ignorado' }).eq('id', item.id);
                    return;
                }

                // -------------------------------------------------------------
                // CASO A: SMS DE RECEBIMENTO DIRETO (com suporte a AUTOENVIO)
                // -------------------------------------------------------------
                if (ehRecebimentoDireto) {
                    const referencia = extrairReferencia(texto);
                    const valorConfirmado = extrairValorMT(texto);

                    let clientePagador = null;
                    const matchPagador = texto.match(/Recebe(?:u|ste)\s+[\d.,]+\s*MT\s+de\s+(?:258)?(8[4567]\d{7})/i);
                    if (matchPagador) {
                        clientePagador = matchPagador[1];
                    } else {
                        const numsGerais = texto.match(/\b(?:258)?(8[4567]\d{7})\b/g) || [];
                        if (numsGerais.length > 0) clientePagador = numsGerais[0];
                    }
                    clientePagador = normalizarNumeroMZ(clientePagador) || sender;

                    // 1. Verifica se o pagador está registado na tabela 'autoenvio'
                    let numeroDestinatario = null;
                    let viaAutoEnvio = false;

                    if (clientePagador) {
                        const { data: regAutoEnvio } = await supabase
                            .from('autoenvio')
                            .select('nr_receber')
                            .eq('nr_pagamento', clientePagador)
                            .maybeSingle();

                        if (regAutoEnvio && regAutoEnvio.nr_receber) {
                            numeroDestinatario = normalizarNumeroMZ(regAutoEnvio.nr_receber);
                            viaAutoEnvio = true;
                            console.log(`⚡ [AUTOENVIO] Número ${clientePagador} encontrado -> Destino automático: ${numeroDestinatario}`);
                        }
                    }

                    // 2. Se não estiver no autoenvio, procura no conteúdo da mensagem (exatamente 84/85 com 9 dígitos)
                    if (!numeroDestinatario) {
                        const matchConteudo = texto.match(/conteudo[:\s]+(?:258)?(8[45]\d{7})\b/i);
                        if (matchConteudo) {
                            numeroDestinatario = normalizarNumeroMZ(matchConteudo[1]);
                        }
                    }

                    // Se não tiver número destinatário válido, cala sem reagir
                    await processarPedidoValidado({
                        itemId: item.id,
                        referencia,
                        valorConfirmado,
                        clientePagador,
                        numeroDestinatario,
                        viaAutoEnvio,
                        calarSemNumero: true
                    });
                    return;
                }

                // -------------------------------------------------------------
                // CASO B: COMPROVATIVO ENVIADO ("Transferiste" / "Confirmado")
                // -------------------------------------------------------------
                if (ehComprovativoEnviado) {
                    const referencia = extrairReferencia(texto);
                    const valorConfirmado = extrairValorMT(texto);
                    const numeroDestinatario = extrairDestinoComprovativo(texto, MEU_NUMERO_VODACOM);

                    // Se não vier com número destinatário válido, ignora e avisa o cliente
                    if (!numeroDestinatario) {
                        await supabase.from('sms_entrada').update({
                            status: 'ignorado',
                            referencia,
                            valor: String(valorConfirmado)
                        }).eq('id', item.id);

                        await enviarSmsCliente(
                            sender,
                            'Envie o comprovativo acompanhado do numero Vodacom que vai receber os megas (ex: 84/85xxxxxxx).'
                        );
                        return;
                    }

                    await processarPedidoValidado({
                        itemId: item.id,
                        referencia,
                        valorConfirmado,
                        clientePagador: sender,
                        numeroDestinatario,
                        viaAutoEnvio: false
                    });
                    return;
                }
            }

            // =========================================================
            // PARTE C: VERIFICAR 'sms_concluidos' (Gravado pelo Macrodroid)
            // =========================================================
            const { data: concluidosPeloMacro, error: errConcluidos } = await supabase
                .from('sms_concluidos')
                .select('*')
                .limit(3);

            if (!errConcluidos && concluidosPeloMacro && concluidosPeloMacro.length > 0) {
                for (let itemConcluido of concluidosPeloMacro) {
                    const referencia = String(itemConcluido.referencia || '').trim();
                    const clienteSender = itemConcluido.sender;
                    const telefoneDestino = itemConcluido.receber || itemConcluido.telefone;
                    const valorTransacao = itemConcluido.valor;

                    if (!referencia || referencia === 'undefined') {
                        await supabase.from('sms_concluidos').delete().eq('id', itemConcluido.id);
                        continue;
                    }

                    let encontradoNaFila = false;
                    let tabelaEncontrada = null;
                    let registoFila = null;

                    for (let tabelaFila of TABELAS_FILA_SMS) {
                        const { data: filaData } = await supabase
                            .from(tabelaFila)
                            .select('*')
                            .eq('referencia', referencia)
                            .maybeSingle();

                        if (filaData) {
                            encontradoNaFila = true;
                            tabelaEncontrada = tabelaFila;
                            registoFila = filaData;
                            break;
                        }
                    }

                    if (encontradoNaFila && registoFila) {
                        await supabase
                            .from(tabelaEncontrada)
                            .update({ status: 'concluido' })
                            .eq('id', registoFila.id);

                        const { data: preco } = await supabase
                            .from('tabela_precos')
                            .select('megas')
                            .eq('valor', valorTransacao)
                            .maybeSingle();

                        const pacoteMegas = preco?.megas || registoFila.pacote || 'N/A';
                        const telefoneFinal = telefoneDestino || registoFila.telefone || 'N/A';
                        const senderFinal = clienteSender || registoFila.sender;
                        const nomeDispositivo = MAPA_DISPOSITIVOS[tabelaEncontrada] || 'Dispositivo 1';
                        const dataHoraAtual = new Date().toLocaleString('pt-PT', { timeZone: 'Africa/Maputo' });

                        const msgConcluidoFinal = `✅ *Transação Concluída Com Sucesso*\n\n💰 *Referência:* ${referencia}\n📱 Telefone: ${telefoneFinal}\n📊 Pacote: ${pacoteMegas}\n⏰ Data/Hora: ${dataHoraAtual}\n📱 Finalizado: ${nomeDispositivo}\n\n_Transferencia Processada Automáticamente Pelo Sistema_`;

                        if (senderFinal) {
                            await enviarSmsCliente(senderFinal, msgConcluidoFinal);
                        }

                        if (globalSock) {
                            await globalSock.sendMessage(GRUPO_AUTORIZADO, { text: msgConcluidoFinal });
                        }

                        await supabase.from('sms_concluidos').delete().eq('id', itemConcluido.id);
                        console.log(`🧹 [SMS_CONCLUIDOS] Registo ${referencia} (${nomeDispositivo}) limpo com sucesso!`);
                    } else {
                        await supabase.from('sms_concluidos').delete().eq('id', itemConcluido.id);
                    }
                }
            }

        } catch (err) {
            console.log("❌ [ROBÔ] Erro no ciclo de processamento:", err.message);
        }
    }, 4000);
}

// ==========================================
// ROTA: CONSULTAR SMS PENDENTES DE SAÍDA
// ==========================================
app.get('/sms-saida', async (req, res) => {
    try {
        const { data: pendentes, error } = await supabase
            .from('sms_saida')
            .select('*')
            .eq('status', 'pendente')
            .limit(5);

        if (error) return res.status(500).json({ erro: error.message });

        if (pendentes && pendentes.length > 0) {
            const ids = pendentes.map(p => p.id);
            await supabase.from('sms_saida').update({ status: 'enviado' }).in('id', ids);
            console.log(`📤 [TERMINAL] Macrodroid consultou a saída. Enviados ${ids.length} registos.`);
        }

        return res.json(pendentes || []);
    } catch (err) {
        return res.status(500).json({ erro: err.message });
    }
});

// ==========================================
// 3. WHATSAPP VIA EVOLUTION API (Webhook de eventos + envio)
// ==========================================
async function tratarMensagemWhatsApp(sock, { messages }) {
        const m = messages[0];
        if (!m.message || m.key.fromMe) return;

        const remoteJid = m.key.remoteJid;
        const participante = m.key.participant || remoteJid;
        const textoMsg = m.message.conversation || m.message.extendedTextMessage?.text || '';

        if (remoteJid.endsWith('@g.us')) {
            console.log(`📌 Grupo detetado ID: ${remoteJid}`);
        }

        if (!remoteJid.endsWith('@g.us') || remoteJid !== GRUPO_AUTORIZADO) {
            return;
        }

        const textoLimpo = textoMsg.trim();
        const comando = textoLimpo.toLowerCase();

        // -------------------------------------------------------------
        // COMANDO .menu (Lista todos os comandos e funcionalidades)
        // -------------------------------------------------------------
        if (comando === '.menu') {
            const textoMenu = `📖 *MENU DE COMANDOS*\n\n` +
                `*⚡ AUTO-ENVIO*\n` +
                `• \`.vernr\` ➔ Lista todos os números cadastrados no auto-envio (pagador ➔ recebe megas).\n` +
                `• \`.vernr 84xxxxxxx\` ➔ Consulta se um número está no auto-envio (como pagador e/ou receptor).\n` +
                `• \`.addnr\` ➔ Assistente para *adicionar* ou *excluir* um número do auto-envio (responda 1/2 e siga os passos; \`cancelar\` interrompe; expira em 2 min).\n\n` +
                `*📦 FILAS DE DISPOSITIVOS*\n` +
                `• \`.ativafila N\` ➔ Ativa a fila filha N (1 a 9) na rotação de pedidos.\n` +
                `• \`.desativafila N\` ➔ Desativa a fila filha N (1 a 9).\n` +
                `• \`.onfila N\` ➔ Mostra o estado da fila N (ativa/desativada) e os pedidos pendentes.\n` +
                `_A fila mãe (Dispositivo 1) está sempre ativa; os pedidos rodam entre ela e as filas ativas._\n\n` +
                `*🤖 AUTOMÁTICO (sem comando)*\n` +
                `• Recebe comprovativos/SMS, valida a referência e o valor, envia o pedido para a fila e avisa neste grupo.\n` +
                `• Notifica aqui quando a transação é concluída.\n\n` +
                `*📋 OUTROS*\n` +
                `• \`.menu\` ➔ Mostra esta lista.`;
            await sock.sendMessage(remoteJid, { text: textoMenu });
            return;
        }

        // -------------------------------------------------------------
        // COMANDO .vernr (Listar todos ou consultar um número específico)
        // -------------------------------------------------------------
        if (comando === '.vernr' || comando.startsWith('.vernr ')) {
            const argumentoBruto = textoLimpo.slice(6).trim();

            if (!argumentoBruto) {
                const { data: lista, error } = await supabase
                    .from('autoenvio')
                    .select('nr_pagamento, nr_receber')
                    .order('id', { ascending: true });

                if (error) {
                    await sock.sendMessage(remoteJid, {
                        text: `❌ Erro ao consultar a tabela *autoenvio*: ${error.message}`
                    });
                    return;
                }

                if (!lista || lista.length === 0) {
                    await sock.sendMessage(remoteJid, {
                        text: '📭 Nenhum número cadastrado no *auto-envio* no momento.'
                    });
                    return;
                }

                const linhas = lista.map((item, idx) =>
                    `${idx + 1}. 💳 Paga: *${item.nr_pagamento}* ➔ 📲 Recebe: *${item.nr_receber}*`
                );

                await sock.sendMessage(remoteJid, {
                    text: `📋 *NÚMEROS DE AUTO-ENVIO (${lista.length})*\n\n${linhas.join('\n')}`
                });
                return;
            }

            const numeroConsulta = normalizarNumeroMZ(argumentoBruto);
            if (!/^\d{9}$/.test(numeroConsulta)) {
                await sock.sendMessage(remoteJid, {
                    text: '⚠️ Número inválido para consulta. Use: `.vernr 877123363`'
                });
                return;
            }

            const { data: encontrados, error } = await supabase
                .from('autoenvio')
                .select('nr_pagamento, nr_receber')
                .or(`nr_pagamento.eq.${numeroConsulta},nr_receber.eq.${numeroConsulta}`);

            if (error) {
                await sock.sendMessage(remoteJid, {
                    text: `❌ Erro ao consultar o número *${numeroConsulta}*: ${error.message}`
                });
                return;
            }

            if (!encontrados || encontrados.length === 0) {
                await sock.sendMessage(remoteJid, {
                    text: `❌ O número *${numeroConsulta}* *NÃO* está na lista de auto-envio (nem como pagador nem como receptor).`
                });
                return;
            }

            const detalhes = encontrados.map((item) => {
                const papeis = [];
                if (item.nr_pagamento === numeroConsulta) papeis.push('💳 *Paga*');
                if (item.nr_receber === numeroConsulta) papeis.push('📲 *Recebe Megas*');
                return `• Papel: ${papeis.join(' e ')}\n  💳 Paga: *${item.nr_pagamento}* ➔ 📲 Recebe: *${item.nr_receber}*`;
            });

            await sock.sendMessage(remoteJid, {
                text: `✅ *Número *${numeroConsulta}* Encontrado no Auto-Envio!*\n\n${detalhes.join('\n\n')}`
            });
            return;
        }

        // -------------------------------------------------------------
        // FLUXO INTERATIVO DO COMANDO .addnr
        // -------------------------------------------------------------
        if (comando === '.addnr') {
            sessoesAddNr.set(participante, {
                etapa: 'ESCOLHER_ACAO',
                expiraEm: Date.now() + TEMPO_EXPIRACAO_SESSAO_MS
            });

            await sock.sendMessage(remoteJid, {
                text: `⚙️ *CONFIGURAÇÃO DE AUTO-ENVIO*\n\nQual operação deseja realizar?\n\n1️⃣ *Adicionar* número\n2️⃣ *Excluir* número\n\n_Responda com *1* (ou *adicionar*), *2* (ou *excluir*), ou digite *cancelar*._`
            });
            return;
        }

        if (sessoesAddNr.has(participante)) {
            const sessao = sessoesAddNr.get(participante);

            if (Date.now() > sessao.expiraEm) {
                sessoesAddNr.delete(participante);
            } else if (!comando.startsWith('.')) {
                if (comando === 'cancelar') {
                    sessoesAddNr.delete(participante);
                    await sock.sendMessage(remoteJid, { text: '❌ Operação de auto-envio cancelada.' });
                    return;
                }

                if (sessao.etapa === 'ESCOLHER_ACAO') {
                    if (comando === '1' || comando === 'adicionar') {
                        sessao.etapa = 'AGUARDAR_NR_PAGAMENTO';
                        sessao.expiraEm = Date.now() + TEMPO_EXPIRACAO_SESSAO_MS;
                        await sock.sendMessage(remoteJid, {
                            text: '📥 Digite o *número que vai enviar o dinheiro* (ex: `841234567` ou `851234567`):'
                        });
                        return;
                    }

                    if (comando === '2' || comando === 'excluir') {
                        sessao.etapa = 'AGUARDAR_NR_EXCLUIR';
                        sessao.expiraEm = Date.now() + TEMPO_EXPIRACAO_SESSAO_MS;
                        await sock.sendMessage(remoteJid, {
                            text: '🗑️ Digite o *número que deseja excluir* do auto-envio:'
                        });
                        return;
                    }

                    await sock.sendMessage(remoteJid, {
                        text: '⚠️ Opção inválida. Responda com *1* (Adicionar), *2* (Excluir) ou *cancelar*.'
                    });
                    return;
                }

                if (sessao.etapa === 'AGUARDAR_NR_PAGAMENTO') {
                    const nrPagamento = normalizarNumeroMZ(textoLimpo);
                    if (!/^8[4567]\d{7}$/.test(nrPagamento)) {
                        await sock.sendMessage(remoteJid, {
                            text: '⚠️ Número inválido. Digite um número moçambicano válido com 9 dígitos (ex: `841234567`):'
                        });
                        return;
                    }

                    sessao.nrPagamento = nrPagamento;
                    sessao.etapa = 'AGUARDAR_NR_RECEBER';
                    sessao.expiraEm = Date.now() + TEMPO_EXPIRACAO_SESSAO_MS;

                    await sock.sendMessage(remoteJid, {
                        text: `✅ Número de pagamento registado: *${nrPagamento}*\n\n📲 Agora digite o *número Vodacom que vai receber os megas* (ex: \`841234567\` ou \`851234567\`):`
                    });
                    return;
                }

                if (sessao.etapa === 'AGUARDAR_NR_RECEBER') {
                    const nrReceber = normalizarNumeroMZ(textoLimpo);
                    if (!/^8[45]\d{7}$/.test(nrReceber)) {
                        await sock.sendMessage(remoteJid, {
                            text: '⚠️ Número de destino inválido. Digite um número Vodacom válido (`84` ou `85` com 9 dígitos):'
                        });
                        return;
                    }

                    const nrPagamento = sessao.nrPagamento;
                    sessoesAddNr.delete(participante);

                    const { data: existente } = await supabase
                        .from('autoenvio')
                        .select('id')
                        .eq('nr_pagamento', nrPagamento)
                        .maybeSingle();

                    let erroDb = null;
                    if (existente) {
                        const { error } = await supabase
                            .from('autoenvio')
                            .update({ nr_receber: nrReceber })
                            .eq('id', existente.id);
                        erroDb = error;
                    } else {
                        const { error } = await supabase
                            .from('autoenvio')
                            .insert([{ nr_pagamento: nrPagamento, nr_receber: nrReceber }]);
                        erroDb = error;
                    }

                    if (erroDb) {
                        await sock.sendMessage(remoteJid, {
                            text: `❌ Erro ao guardar no banco de dados: ${erroDb.message}`
                        });
                    } else {
                        await sock.sendMessage(remoteJid, {
                            text: `✅ *Auto-Envio Configurado com Sucesso!*\n\n💳 *Pagador:* ${nrPagamento}\n📲 *Recebe Megas:* ${nrReceber}`
                        });
                    }
                    return;
                }

                if (sessao.etapa === 'AGUARDAR_NR_EXCLUIR') {
                    const nrExcluir = normalizarNumeroMZ(textoLimpo);
                    if (!/^\d{9}$/.test(nrExcluir)) {
                        await sock.sendMessage(remoteJid, {
                            text: '⚠️ Número inválido. Digite os 9 dígitos do número que pretende excluir:'
                        });
                        return;
                    }

                    sessoesAddNr.delete(participante);

                    const { data: removidos, error: erroDel } = await supabase
                        .from('autoenvio')
                        .delete()
                        .or(`nr_pagamento.eq.${nrExcluir},nr_receber.eq.${nrExcluir}`)
                        .select();

                    if (erroDel) {
                        await sock.sendMessage(remoteJid, {
                            text: `❌ Erro ao excluir do banco de dados: ${erroDel.message}`
                        });
                    } else if (!removidos || removidos.length === 0) {
                        await sock.sendMessage(remoteJid, {
                            text: `⚠️ Nenhum registo encontrado na tabela *autoenvio* para o número *${nrExcluir}*.`
                        });
                    } else {
                        await sock.sendMessage(remoteJid, {
                            text: `🗑️ *Auto-Envio Removido com Sucesso!*\n\nNúmero *${nrExcluir}* excluído (${removidos.length} registo(s) removido(s)).`
                        });
                    }
                    return;
                }
            }
        }

        // -------------------------------------------------------------
        // COMANDOS DE CONTROLO DAS FILAS
        // -------------------------------------------------------------
        if (comando.startsWith('.ativafila')) {
            const numeroFila = comando.replace('.ativafila', '').trim();
            const nomeTabela = `fila_sms_${numeroFila}`;
            if (estadoFilas.hasOwnProperty(nomeTabela)) {
                estadoFilas[nomeTabela] = true;
                await sock.sendMessage(remoteJid, { text: `🟢 Fila ${numeroFila} (${nomeTabela} - ${MAPA_DISPOSITIVOS[nomeTabela]}) foi ATIVADA com sucesso!` });
            }
        }

        if (comando.startsWith('.desativafila')) {
            const numeroFila = comando.replace('.desativafila', '').trim();
            const nomeTabela = `fila_sms_${numeroFila}`;
            if (estadoFilas.hasOwnProperty(nomeTabela)) {
                estadoFilas[nomeTabela] = false;
                await sock.sendMessage(remoteJid, { text: `🔴 Fila ${numeroFila} (${nomeTabela} - ${MAPA_DISPOSITIVOS[nomeTabela]}) foi DESATIVADA.` });
            }
        }

        if (comando.startsWith('.onfila')) {
            const numeroFila = comando.replace('.onfila', '').trim();
            const nomeTabela = `fila_sms_${numeroFila}`;

            if (estadoFilas.hasOwnProperty(nomeTabela)) {
                const estaAtiva = estadoFilas[nomeTabela];

                const { count } = await supabase
                    .from(nomeTabela)
                    .select('*', { count: 'exact', head: true })
                    .eq('status', 'pendente');

                const statusTexto = estaAtiva ? '🟢 ATIVA' : '🔴 DESATIVADA';
                const respostaStatus = `📊 *STATUS DA FILA ${numeroFila}*\n\n📌 Tabela: \`${nomeTabela}\` (${MAPA_DISPOSITIVOS[nomeTabela]})\n⚡ Estado: ${statusTexto}\n📦 Pedidos pendentes: ${count || 0}`;

                await sock.sendMessage(remoteJid, { text: respostaStatus });
            }
        }
}

// Webhook da Evolution API (eventos MESSAGES_UPSERT)
app.post(['/webhook/evolution', '/webhook/evolution/:evento'], async (req, res) => {
    const tokenEsperado = process.env.WEBHOOK_TOKEN;
    if (tokenEsperado && req.query.token !== tokenEsperado) {
        return res.status(401).json({ erro: 'não autorizado' });
    }
    res.json({ ok: true });

    try {
        const corpo = req.body || {};
        const evento = String(corpo.event || '').toLowerCase().replace(/_/g, '.');
        if (corpo.instance && evolution.EVOLUTION_INSTANCE && corpo.instance !== evolution.EVOLUTION_INSTANCE) return;

        if (evento === 'connection.update') {
            const estado = corpo.data?.state || corpo.data?.connection;
            if (estado === 'open') console.log('✅ ROBÔ WHATSAPP ONLINE E CONECTADO AO GRUPO!');
            else if (estado) console.log(`⚠️ [EVOLUTION] Estado da conexão: ${estado}`);
            return;
        }
        if (evento !== 'messages.upsert') return;

        const dados = corpo.data;
        const messages = Array.isArray(dados?.messages) ? dados.messages : (Array.isArray(dados) ? dados : [dados]);
        const validas = messages.filter((m) => m && m.key);
        if (validas.length === 0) return;
        await tratarMensagemWhatsApp(globalSock, { messages: validas });
    } catch (err) {
        console.log('❌ [EVOLUTION] Erro ao tratar webhook:', err.message);
    }
});

// Página para ligar o WhatsApp (QR code ou código de pareamento com ?numero=258...). Exige WEBHOOK_TOKEN.
app.get('/evolution/qr', async (req, res) => {
    const tokenEsperado = process.env.WEBHOOK_TOKEN;
    if (!tokenEsperado || req.query.token !== tokenEsperado) return res.status(401).send('não autorizado');
    try {
        const r = await evolution.ligarInstancia(req.query.numero ? String(req.query.numero).replace(/\D/g, '') : null);
        const img = r.base64 ? `<img src="${String(r.base64).replace(/"/g, '')}" width="320">` : '';
        const codigo = r.pairingCode ? `<h2>Código: ${String(r.pairingCode).replace(/[^A-Za-z0-9-]/g, '')}</h2>` : '';
        res.send(`<html><body style="font-family:sans-serif;text-align:center"><h3>Instância ${evolution.EVOLUTION_INSTANCE}</h3>${img}${codigo}${!img && !codigo ? '<p>Já ligada ou sem QR disponível. Atualize em instantes.</p>' : ''}</body></html>`);
    } catch (err) {
        res.status(500).send(`Erro: ${err.message}`);
    }
});

async function iniciarWhatsAppBot() {
    globalSock = evolution.sock;

    if (!evolution.configurado()) {
        console.log('⚠️ [EVOLUTION] Defina EVOLUTION_API_URL, EVOLUTION_API_KEY e EVOLUTION_INSTANCE.');
        if (process.env.EVOLUTION_API_URL && process.env.EVOLUTION_API_KEY) {
            try {
                const instancias = await evolution.listarInstancias();
                console.log('📋 [EVOLUTION] Instâncias disponíveis:', JSON.stringify(instancias));
            } catch (err) {
                console.log('⚠️ [EVOLUTION] Não foi possível listar instâncias:', err.message);
            }
        }
        return;
    }

    try {
        if (await evolution.garantirInstancia()) {
            console.log(`🆕 [EVOLUTION] Instância "${evolution.EVOLUTION_INSTANCE}" criada. Ligue o WhatsApp em /evolution/qr?token=<WEBHOOK_TOKEN>`);
        }
    } catch (err) {
        console.log('❌ [EVOLUTION] Falha ao garantir a instância:', err.message);
    }

    const base = process.env.WEBHOOK_BASE_URL
        || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : null);
    if (base) {
        const token = process.env.WEBHOOK_TOKEN ? `?token=${encodeURIComponent(process.env.WEBHOOK_TOKEN)}` : '';
        const urlWebhook = `${base.replace(/\/+$/, '')}/webhook/evolution${token}`;
        try {
            // Não sobrescreve um webhook já usado por outro serviço (salvo WEBHOOK_FORCE=true)
            let existente = null;
            try { existente = await evolution.webhookAtual(); } catch { /* sem webhook */ }
            const urlExistente = existente && existente.enabled !== false ? existente.url : null;
            if (urlExistente && urlExistente !== urlWebhook && process.env.WEBHOOK_FORCE !== 'true') {
                console.log(`⚠️ [EVOLUTION] A instância já tem outro webhook (${String(urlExistente).split('?')[0]}); não foi alterado. Use uma instância própria ou WEBHOOK_FORCE=true.`);
            } else {
                await evolution.registarWebhook(urlWebhook);
                console.log('🔗 [EVOLUTION] Webhook registado na instância.');
            }
        } catch (err) {
            console.log('❌ [EVOLUTION] Falha ao registar webhook:', err.message);
        }
    } else {
        console.log('ℹ️ [EVOLUTION] Sem WEBHOOK_BASE_URL/RAILWAY_PUBLIC_DOMAIN: configure o webhook manualmente na Evolution.');
    }

    try {
        const st = await evolution.estadoConexao();
        console.log('📡 [EVOLUTION] Estado da instância:', st?.instance?.state || JSON.stringify(st));
    } catch (err) {
        console.log('⚠️ [EVOLUTION] Não foi possível obter o estado da instância:', err.message);
    }
}

// Configuração de porta dinâmica e universal compatível com Railway
const PORTA = process.env.PORT || 3000;
app.listen(PORTA, '0.0.0.0', () => {
    console.log(`\n==================================================`);
    console.log(`🌐 Servidor SMS rodando na porta ${PORTA} ✅`);
    console.log(`🤖 Robô processador em segundo plano ativado!`);
    console.log(`==================================================\n`);
    garantirEsquema()
        .catch((err) => console.log('❌ [DB] Falha ao verificar o esquema:', err.message))
        .then(() => verificarMacrodroidApi())
        .catch((err) => console.log('❌ [MACRODROID_API] Falha na verificação:', err.message))
        .then(() => {
            iniciarRoboProcessamentoSMS();
            iniciarWhatsAppBot();
        });
});

