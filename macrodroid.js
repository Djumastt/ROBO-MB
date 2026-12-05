// Ponte para a Macrodroid_api (API REST estilo PostgREST sobre o Postgres).
// Quando MACRODROID_API_URL está definida, as tabelas que o MacroDroid lê/escreve
// (entrada/saída de SMS, SMS concluídos e filas de dispositivos) passam por ela,
// em vez de serem acedidas diretamente. O restante (regras do index.js) não muda.
const URL_BASE = (process.env.MACRODROID_API_URL || '').replace(/\/+$/, '');
const API_KEY = process.env.MACRODROID_API_KEY || '';

const TABELAS = new Set([
    'sms_entrada', 'sms_saida', 'sms_concluidos',
    'fila_sms', ...Array.from({ length: 9 }, (_, i) => `fila_sms_${i + 1}`)
]);

const ativo = () => Boolean(URL_BASE && API_KEY);
const rotear = (tabela) => ativo() && TABELAS.has(tabela);

async function pedir(metodo, caminho, corpo) {
    const resp = await fetch(`${URL_BASE}/rest/v1/${caminho}`, {
        method: metodo,
        headers: { 'Content-Type': 'application/json', apikey: API_KEY, Authorization: `Bearer ${API_KEY}` },
        body: corpo !== undefined ? JSON.stringify(corpo) : undefined,
        signal: AbortSignal.timeout(15000)
    });
    const texto = await resp.text();
    let json = null;
    try { json = texto ? JSON.parse(texto) : null; } catch { /* resposta não JSON */ }
    if (!resp.ok) throw new Error(`Macrodroid_api ${resp.status}: ${(json && json.erro) || texto.slice(0, 200)}`);
    return json;
}

const enc = (v) => encodeURIComponent(String(v));

function filtros(consulta) {
    return consulta.filtros.map((f) => {
        if (f.tipo === 'eq') return `${f.col}=eq.${enc(f.val)}`;
        if (f.tipo === 'in') return `${f.col}=in.(${f.val.map(enc).join(',')})`;
        throw new Error('Filtro .or() não suportado nas tabelas do MacroDroid');
    });
}

// Traduz uma Consulta (db.js) para chamadas REST da Macrodroid_api.
async function executar(c) {
    try {
        const tabela = c.tabela;
        const partes = filtros(c);
        const qs = partes.length ? `?${partes.join('&')}` : '';

        if (c.op === 'select') {
            const extra = [];
            if (c.ordem.length) extra.push(`order=${c.ordem.map((o) => o.replace(/"/g, '').replace(' ASC', '.asc').replace(' DESC', '.desc')).join(',')}`);
            const contar = Boolean(c.opts.head && c.opts.count);
            if (c.limite !== null && !contar) extra.push(`limit=${parseInt(c.limite, 10)}`);
            if (contar) extra.push('limit=1000');
            const url = `${tabela}${[...partes, ...extra].length ? '?' + [...partes, ...extra].join('&') : ''}`;
            const rows = (await pedir('GET', url)) || [];
            if (contar) return { data: null, error: null, count: rows.length };
            if (c.single) {
                if (rows.length > 1) return { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned' } };
                return { data: rows[0] || null, error: null };
            }
            return { data: rows, error: null };
        }
        if (c.op === 'insert') {
            const rows = await pedir('POST', tabela, c.dados);
            return { data: c.retornar ? rows : null, error: null };
        }
        if (c.op === 'update') {
            const rows = await pedir('PATCH', `${tabela}${qs}`, c.dados);
            return { data: c.retornar ? rows : null, error: null };
        }
        const rows = await pedir('DELETE', `${tabela}${qs}`);
        return { data: c.retornar ? rows : null, error: null };
    } catch (err) {
        return { data: null, error: { message: err.message }, count: null };
    }
}

// Confirma que a Macrodroid_api vê as tabelas (mesma base de dados do bot).
async function verificar(tabelas) {
    const faltam = [];
    for (const t of tabelas) {
        try { await pedir('GET', `${t}?limit=1`); } catch (err) { faltam.push(`${t} (${err.message})`); }
    }
    if (faltam.length) {
        console.log(`❌ [MACRODROID_API] Tabelas inacessíveis via API: ${faltam.join('; ')}`);
        console.log('   Verifique se a Macrodroid_api usa o mesmo DATABASE_URL do bot e se a API_KEY está correta.');
    } else {
        console.log(`🔌 [MACRODROID_API] Ligada: ${tabelas.length} tabelas acessíveis via ${URL_BASE}`);
    }
}

module.exports = { ativo, rotear, executar, verificar };
