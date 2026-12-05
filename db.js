// Camada de acesso ao Postgres do Railway.
// Expõe uma API compatível com o subconjunto do supabase-js usado no index.js
// (from().select/insert/update/delete + eq/in/or/order/limit/maybeSingle),
// para que toda a lógica do index.js permaneça igual.
const { Pool, types } = require('pg');
const macrodroid = require('./macrodroid');

// PostgREST devolve int8/numeric como números JSON; replicamos esse comportamento.
types.setTypeParser(20, (v) => Number(v));     // int8
types.setTypeParser(1700, (v) => Number(v));   // numeric

function criarPool() {
    const url = process.env.DATABASE_URL || process.env.DATABASE_PUBLIC_URL;
    const sslMode = String(process.env.PGSSLMODE || '').toLowerCase();
    const usaProxyPublico = url && /proxy\.rlwy\.net|\.railway\.app/.test(url);
    const ssl = (sslMode && sslMode !== 'disable') || usaProxyPublico ? { rejectUnauthorized: false } : undefined;

    const cfg = {
        max: parseInt(process.env.PG_POOL_MAX || '10', 10),
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000,
        ssl
    };
    if (url) {
        cfg.connectionString = url;
    } else {
        cfg.host = process.env.PGHOST;
        cfg.port = parseInt(process.env.PGPORT || '5432', 10);
        cfg.database = process.env.PGDATABASE;
        cfg.user = process.env.PGUSER;
        cfg.password = process.env.PGPASSWORD;
    }
    return new Pool(cfg);
}

const pool = criarPool();
pool.on('error', (err) => console.log('❌ [DB] Erro no pool Postgres:', err.message));

const IDENT = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
function ident(nome) {
    if (!IDENT.test(nome)) throw new Error(`Identificador inválido: ${nome}`);
    return `"${nome}"`;
}

class Consulta {
    constructor(tabela) {
        this.tabela = tabela;
        this.op = 'select';
        this.colunas = '*';
        this.opts = {};
        this.dados = null;
        this.filtros = []; // { sql(params) }
        this.ordem = [];
        this.limite = null;
        this.retornar = false;
        this.single = false;
    }

    select(colunas = '*', opts = {}) {
        if (this.op === 'select') {
            this.colunas = colunas;
            this.opts = opts;
        } else {
            this.retornar = true; // insert/update/delete(...).select()
        }
        return this;
    }
    insert(linhas) { this.op = 'insert'; this.dados = Array.isArray(linhas) ? linhas : [linhas]; return this; }
    update(valores) { this.op = 'update'; this.dados = valores; return this; }
    delete() { this.op = 'delete'; return this; }

    eq(col, val) { this.filtros.push({ tipo: 'eq', col, val }); return this; }
    in(col, lista) { this.filtros.push({ tipo: 'in', col, val: lista }); return this; }
    // Formato PostgREST: "coluna.eq.valor,coluna2.eq.valor2"
    or(expr) {
        const partes = String(expr).split(',').map((s) => s.trim()).filter(Boolean);
        const alternativas = partes.map((parte) => {
            const m = parte.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\.eq\.(.*)$/);
            if (!m) throw new Error(`Filtro .or() não suportado: ${parte}`);
            return { col: m[1], val: m[2] };
        });
        this.filtros.push({ tipo: 'or', alternativas });
        return this;
    }
    order(col, { ascending = true } = {}) { this.ordem.push(`${ident(col)} ${ascending ? 'ASC' : 'DESC'}`); return this; }
    limit(n) { this.limite = n; return this; }
    maybeSingle() { this.single = true; return this; }

    _where(params) {
        if (!this.filtros.length) return '';
        return ' WHERE ' + this.filtros.map((f) => {
            if (f.tipo === 'eq') { params.push(f.val); return `${ident(f.col)} = $${params.length}`; }
            if (f.tipo === 'in') { params.push(f.val); return `${ident(f.col)} = ANY($${params.length})`; }
            const conds = f.alternativas.map((a) => { params.push(a.val); return `${ident(a.col)}::text = $${params.length}`; });
            return `(${conds.join(' OR ')})`;
        }).join(' AND ');
    }

    async _executar() {
        // Tabelas partilhadas com o MacroDroid passam pela Macrodroid_api (quando configurada)
        if (macrodroid.rotear(this.tabela)) return macrodroid.executar(this);

        const params = [];
        const t = ident(this.tabela);
        let sql;
        let contarApenas = false;

        if (this.op === 'select') {
            if (this.opts.head && this.opts.count) {
                contarApenas = true;
                sql = `SELECT COUNT(*)::int AS count FROM ${t}`;
            } else {
                const cols = this.colunas.trim() === '*'
                    ? '*'
                    : this.colunas.split(',').map((c) => ident(c.trim())).join(', ');
                sql = `SELECT ${cols} FROM ${t}`;
            }
            sql += this._where(params);
            if (!contarApenas) {
                if (this.ordem.length) sql += ' ORDER BY ' + this.ordem.join(', ');
                if (this.limite !== null) sql += ` LIMIT ${parseInt(this.limite, 10)}`;
            }
        } else if (this.op === 'insert') {
            const cols = Object.keys(this.dados[0]);
            const valores = this.dados.map((linha) => '(' + cols.map((c) => { params.push(linha[c]); return `$${params.length}`; }).join(', ') + ')');
            sql = `INSERT INTO ${t} (${cols.map(ident).join(', ')}) VALUES ${valores.join(', ')}`;
            if (this.retornar) sql += ' RETURNING *';
        } else if (this.op === 'update') {
            const cols = Object.keys(this.dados);
            const sets = cols.map((c) => { params.push(this.dados[c]); return `${ident(c)} = $${params.length}`; });
            sql = `UPDATE ${t} SET ${sets.join(', ')}` + this._where(params);
            if (this.retornar) sql += ' RETURNING *';
        } else {
            sql = `DELETE FROM ${t}` + this._where(params);
            if (this.retornar) sql += ' RETURNING *';
        }

        const res = await pool.query(sql, params);
        if (contarApenas) return { data: null, error: null, count: res.rows[0].count };

        if (this.single) {
            if (res.rows.length > 1) {
                return { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned' } };
            }
            return { data: res.rows[0] || null, error: null };
        }
        const retornaLinhas = this.op === 'select' || this.retornar;
        return { data: retornaLinhas ? res.rows : null, error: null };
    }

    then(resolve, reject) {
        return this._executar().catch((err) => ({ data: null, error: { message: err.message }, count: null })).then(resolve, reject);
    }
}

const db = { from: (tabela) => new Consulta(tabela) };

// ==========================================
// Verificação / criação automática do esquema
// ==========================================
const TS = 'timestamptz DEFAULT now()';
const ESQUEMA = {
    sms_entrada: { created_at: TS, sender: 'text', receber: 'text', referencia: 'text', valor: 'text', status: 'text' },
    sms_saida: { created_at: TS, telefone: 'text', mensagem: 'text', status: 'text' },
    memoria_aguardando: { created_at: TS, sender: 'text', valor: 'text', referencia: 'text' },
    transecoes_pendentes: { created_at: TS, referencia: 'text', valor: 'text', status: 'text' },
    tabela_precos: { created_at: TS, valor: 'text', megas: 'text' },
    sms_macro: { created_at: TS, referencia: 'text', valor: 'text', sender: 'text' },
    sms_concluidos: { created_at: TS, referencia: 'text', sender: 'text', receber: 'text', telefone: 'text', valor: 'text' },
    autoenvio: { created_at: TS, nr_pagamento: 'text', nr_receber: 'text' },
    comandos_customizados: { created_at: TS, comando: 'text', resposta: 'text' }
};
['fila_sms', ...Array.from({ length: 9 }, (_, i) => `fila_sms_${i + 1}`)].forEach((f) => {
    ESQUEMA[f] = { created_at: TS, telefone: 'text', pacote: 'text', status: 'text', sender: 'text', referencia: 'text' };
});

// Só cria o que falta; nunca apaga nem altera tabelas/colunas/dados existentes.
async function garantirEsquema() {
    const cliente = await pool.connect();
    try {
        for (const [tabela, colunas] of Object.entries(ESQUEMA)) {
            await cliente.query(`CREATE TABLE IF NOT EXISTS ${ident(tabela)} (id BIGSERIAL PRIMARY KEY)`);
            for (const [coluna, tipo] of Object.entries(colunas)) {
                await cliente.query(`ALTER TABLE ${ident(tabela)} ADD COLUMN IF NOT EXISTS ${ident(coluna)} ${tipo}`);
            }
        }
        // O MacroDroid grava só sender/receber em sms_entrada: define valores por omissão
        // (apenas onde ainda não existe default; não altera linhas existentes).
        const DEFAULTS = { status: "'pendente'", referencia: "'PENDENTE'", valor: "'0'" };
        for (const [coluna, valor] of Object.entries(DEFAULTS)) {
            const { rows } = await cliente.query(
                `SELECT column_default FROM information_schema.columns
                  WHERE table_schema = current_schema() AND table_name = 'sms_entrada' AND column_name = $1`,
                [coluna]
            );
            if (rows.length && rows[0].column_default === null) {
                await cliente.query(`ALTER TABLE "sms_entrada" ALTER COLUMN ${ident(coluna)} SET DEFAULT ${valor}`);
            }
        }
        console.log(`🗄️ [DB] Esquema verificado (${Object.keys(ESQUEMA).length} tabelas).`);
    } finally {
        cliente.release();
    }
}

// Esquema das tabelas usadas pelo MacroDroid (verificadas via Macrodroid_api quando ativa)
const TABELAS_MACRODROID = Object.keys(ESQUEMA).filter((t) => macrodroid.rotear(t));
async function verificarMacrodroidApi() {
    if (!macrodroid.ativo()) return;
    await macrodroid.verificar(TABELAS_MACRODROID);
}

module.exports = { db, pool, garantirEsquema, verificarMacrodroidApi };
