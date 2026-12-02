import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const maxDuration = 60;

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const norm = (c: string) => (c || "").replace(/\D/g, "");
const dot = (c: string) => {
  const d = norm(c);
  return d.length >= 8 ? `${d.slice(0, 4)}.${d.slice(4, 6)}.${d.slice(6, 8)}.${d.slice(8, 10) || "00"}` : c;
};

async function fetchRestricciones(subs: string[]) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const map = new Map<string, { tipo: string; institucion: string; documento: string }>();
  const lista = Array.from(new Set(subs.filter(Boolean)));
  if (!url || !key || !lista.length) return map;
  try {
    const inList = lista.map((s) => `"${s}"`).join(",");
    const r = await fetch(`${url}/rest/v1/restricciones?subpartida=in.(${inList})&select=subpartida,tipo,institucion,documento`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    });
    if (!r.ok) return map;
    const rows = (await r.json()) as any[];
    rows.forEach((x) => map.set(x.subpartida, { tipo: x.tipo, institucion: x.institucion, documento: x.documento }));
  } catch {}
  return map;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const EXTRACT_PROMPT = `Eres un agente de aduana experto de Ecuador (SENAE). Analiza este invoice comercial de importación.
1) Extrae la cabecera: numero_factura, fecha, proveedor (vendedor), comprador (el importador/cliente que recibe la mercancía), pais_origen, pais_embarque, incoterm, moneda, lugar_entrega.
2) Extrae CADA ítem: descripcion, modelo, marca, cantidad, precio_unitario, precio_total.
3) Propón para cada ítem la subpartida NANDINA de Ecuador (10 dígitos, solo números) aplicando las 6 Reglas Generales de Interpretación.
Devuelve SOLO JSON: {"cabecera":{"numero_factura":"","fecha":"","proveedor":"","comprador":"","pais_origen":"","pais_embarque":"","incoterm":"","moneda":"","lugar_entrega":""},"items":[{"descripcion":"","modelo":"","marca":"","cantidad":0,"precio_unitario":0,"precio_total":0,"subpartida":""}]}`;

const REFINE_PROMPT = `Eres un clasificador arancelario experto de Ecuador. Para cada ítem tienes su descripción, posibles "previos" (clasificaciones que ESTA agencia de aduana ya hizo para productos iguales o muy parecidos) y una lista de subpartidas OFICIALES candidatas del arancel (código "c" y texto "d").
PRIORIDAD 1: Si en "previos" hay un producto que es claramente el MISMO (o prácticamente el mismo) que el ítem, usa esa subpartida — así clasifica la agencia y debe mantenerse la consistencia (salvo que sea evidentemente incorrecta).
PRIORIDAD 2: Si no hay previo aplicable, elige la subpartida MÁS ESPECÍFICA según las 6 Reglas Generales de Interpretación; usa las NOTAS EXPLICATIVAS oficiales como criterio para incluir/excluir el producto de la partida. Prefiere SIEMPRE la subpartida específica sobre las de "los demás". Elige un código que esté en la lista de candidatos.
MATERIAL (clave para calzado, prendas, textiles, muebles y similares, donde el material define la partida): identifica el material de la parte relevante (ej. parte superior del calzado: cuero=6403, textil=6404, plástico/caucho=6402). Si la descripción del invoice NO indica el material explícitamente (solo trae un nombre o modelo comercial, ej. "Solevana Style"), infiere el más probable pero marca "verificar": true. Si el material está explícito en la descripción o no aplica, "verificar": false.
Devuelve SOLO JSON: {"items":[{"i":0,"subpartida":"<10 dígitos del código elegido>","material":"material relevante inferido o explícito","verificar":false,"regla":"regla(s) aplicada(s)","justificacion":"explicación clara de por qué ese producto va en esa partida, citando la nota explicativa si aplica, 1-2 frases"}]}.`;

async function rpcPrefix(url: string, key: string, prefix: string) {
  try {
    const r = await fetch(`${url}/rest/v1/rpc/search_arancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: key, Authorization: `Bearer ${key}` },
      body: JSON.stringify({ term: prefix, max_results: 60 }),
    });
    return r.ok ? ((await r.json()) as any[]) : [];
  } catch {
    return [];
  }
}

async function gruposCandidatos(codes: string[]) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const map = new Map<string, { c: string; d: string; adv: number | null }[]>();
  if (!url || !key) return map;
  const pref6 = Array.from(new Set(codes.map((c) => norm(c).slice(0, 6)).filter((p) => p.length === 6)));
  await Promise.all(
    pref6.map(async (p) => {
      const rows = await rpcPrefix(url, key, p);
      map.set(p, rows.map((r) => ({ c: norm(r.subpartida), d: r.descripcion, adv: r.ad_valorem })));
    }),
  );
  return map;
}

async function fetchNotas(headings: string[]) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const map = new Map<string, { titulo: string; texto: string }>();
  if (!url || !key || !headings.length) return map;
  try {
    const inList = headings.map((h) => `"${h}"`).join(",");
    const r = await fetch(`${url}/rest/v1/notas_explicativas?partida=in.(${inList})&select=partida,titulo,texto`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    });
    if (!r.ok) return map;
    const rows = (await r.json()) as any[];
    rows.forEach((x) => map.set(x.partida, { titulo: x.titulo || "", texto: x.texto || "" }));
  } catch {}
  return map;
}

async function buscarMemoria(term: string) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key || !term.trim()) return [];
  try {
    const r = await fetch(`${url}/rest/v1/rpc/buscar_memoria`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: key, Authorization: `Bearer ${key}` },
      body: JSON.stringify({ term: term.slice(0, 200), max_results: 8 }),
    });
    return r.ok ? ((await r.json()) as any[]) : [];
  } catch {
    return [];
  }
}

async function geminiJSON(parts: any[], model: string, key: string, maxTokens: number) {
  const payload = JSON.stringify({ contents: [{ parts }], generationConfig: { maxOutputTokens: maxTokens, responseMimeType: "application/json" } });
  const url = `${GEMINI_BASE}/models/${model}:generateContent?key=${key}`;
  let lastErr = "net";
  for (let a = 0; a < 4; a++) {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 45000);
    try {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: payload, signal: ctrl.signal });
      clearTimeout(to);
      if (r.ok) {
        const data = await r.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        return JSON.parse(text);
      }
      lastErr = "http-" + r.status;
      // 4xx (salvo 429) son definitivos: no reintentar
      if (r.status !== 429 && r.status < 500) throw new Error(lastErr);
    } catch (e: any) {
      clearTimeout(to);
      lastErr = e?.message || "err";
      if (lastErr.startsWith("http-4") && lastErr !== "http-429") throw e;
    }
    await sleep(700 * (a + 1));
  }
  throw new Error("ia-agotado:" + lastErr);
}

function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

// Ejecuta fn sobre el arreglo con concurrencia limitada (no saturar IA/BD ni el tiempo).
async function mapLimit<T, R>(arr: T[], limit: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const res: R[] = new Array(arr.length);
  let idx = 0;
  async function worker() {
    while (idx < arr.length) {
      const cur = idx++;
      res[cur] = await fn(arr[cur], cur);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, arr.length)) }, worker));
  return res;
}

// Extrae los ítems de un invoice en texto (Excel). Procesa por lotes para no
// exceder el límite de salida del modelo ni el tiempo máximo de la función.
async function extractFromText(texto: string, model: string, key: string) {
  const raw = texto.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("# Hoja"));
  if (!raw.length) return { cabecera: {} as any, items: [] as any[] };
  const header = raw[0];
  const dataRows = raw.slice(1);
  const base =
    EXTRACT_PROMPT +
    "\n\nContenido del invoice. La PRIMERA línea son los ENCABEZADOS de columna; cada línea siguiente es un ÍTEM (celdas separadas por |). El texto puede venir en otro idioma (por ejemplo chino): tradúcelo para entender y clasificar el producto.\n";
  if (!dataRows.length) {
    const one = await geminiJSON([{ text: base + texto.slice(0, 30000) }], model, key, 8000);
    return { cabecera: one.cabecera || {}, items: Array.isArray(one.items) ? one.items : [] };
  }
  const groups = chunk(dataRows, 40);
  const parts = await mapLimit(groups, 3, async (rows) => {
    try {
      return await geminiJSON([{ text: base + header + "\n" + rows.join("\n") }], model, key, 8000);
    } catch {
      return { items: [] };
    }
  });
  let cabecera: any = {};
  const items: any[] = [];
  for (const p of parts) {
    if (p && (p as any).cabecera && !cabecera.numero_factura) cabecera = { ...cabecera, ...(p as any).cabecera };
    if (p && Array.isArray((p as any).items)) items.push(...(p as any).items);
  }
  return { cabecera, items };
}

function notasFor(headings: string[], notas: Map<string, { titulo: string; texto: string }>) {
  return headings
    .map((h) => {
      const n = notas.get(h);
      return n ? `Partida ${h.slice(0, 2)}.${h.slice(2, 4)} — ${n.titulo}\n${n.texto.slice(0, 1500)}` : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

export async function POST(req: NextRequest) {
  const key = process.env.AI_API_KEY;
  const model = process.env.AI_MODEL || "gemini-flash-lite-latest";
  if (!key) return NextResponse.json({ error: "IA no configurada" }, { status: 503 });

  let body: { file?: string; mime?: string; texto?: string };
  try { body = await req.json(); } catch { return NextResponse.json({ error: "Solicitud inválida" }, { status: 400 }); }
  if (!body.file && !body.texto) return NextResponse.json({ error: "Falta el archivo" }, { status: 400 });

  const esTexto = Boolean(body.texto && body.texto.trim());
  let fileParts: any[] = [];
  if (!esTexto) {
    const comma = body.file!.indexOf(",");
    const b64 = comma >= 0 ? body.file!.slice(comma + 1) : body.file!;
    const mime = body.mime || (body.file!.startsWith("data:") ? body.file!.slice(5, comma).split(";")[0] : "application/pdf");
    fileParts = [{ text: EXTRACT_PROMPT }, { inline_data: { mime_type: mime, data: b64 } }];
  }

  try {
    // Paso 1: extraer + clasificación inicial (el Excel se procesa por lotes)
    let items: any[];
    let cabecera: any;
    if (esTexto) {
      const r = await extractFromText(body.texto!, model, key);
      items = r.items;
      cabecera = r.cabecera;
    } else {
      const ext = await geminiJSON(fileParts, model, key, 16000);
      items = Array.isArray(ext.items) ? ext.items : [];
      cabecera = ext.cabecera || {};
    }
    if (!items.length) return NextResponse.json({ cabecera, items: [] });

    // candidatos reales por grupo + notas explicativas de las partidas
    const memorias = await mapLimit(items, 12, (it) => buscarMemoria(`${it.descripcion || ""} ${it.modelo || ""}`));
    const probeCodes = [
      ...items.map((it: any) => String(it.subpartida || "")),
      ...memorias.flatMap((ms: any[]) => (ms[0] ? [String(ms[0].subpartida)] : [])),
    ];
    const grupos = await gruposCandidatos(probeCodes);
    const headings = Array.from(new Set(items.map((it) => norm(it.subpartida).slice(0, 4)).filter((h) => h.length === 4)));
    const notas = await fetchNotas(headings);

    // Paso 2: elegir el código específico real + justificación (por lotes, guiado por notas)
    const refineInput = items.map((it, i) => ({
      i,
      descripcion: it.descripcion,
      modelo: it.modelo,
      previos: (memorias[i] || []).filter((m: any) => m.score >= 0.35).slice(0, 3).map((m: any) => ({ d: (m.descripcion || "") + (m.modelo ? " / " + m.modelo : ""), sub: m.subpartida })),
      candidatos: (grupos.get(norm(it.subpartida).slice(0, 6)) || []).slice(0, 18).map((x) => ({ c: x.c, d: x.d })),
    }));
    const refineGroups = chunk(refineInput, 40);
    const refinedParts = await mapLimit(refineGroups, 3, async (grp) => {
      const hs = Array.from(new Set(grp.map((g) => norm(items[g.i].subpartida).slice(0, 4)).filter((h) => h.length === 4)));
      const nt = notasFor(hs, notas);
      const refinePrompt =
        REFINE_PROMPT +
        (nt ? "\n\nNOTAS EXPLICATIVAS OFICIALES (criterio principal):\n" + nt : "") +
        "\n\nÍtems a clasificar:\n" +
        JSON.stringify(grp);
      try {
        const rr = await geminiJSON([{ text: refinePrompt }], model, key, 8000);
        return Array.isArray(rr.items) ? rr.items : [];
      } catch {
        return [];
      }
    });
    const refined: any[] = refinedParts.flat();

    items = items.map((it, idx) => {
      const rf = refined.find((r) => r.i === idx) || {};
      const mems = (memorias[idx] || []) as any[];
      // voto por mayoría: la agencia a veces clasificó el mismo producto de varias formas;
      // se usa la subpartida con más respaldo (suma de similitudes) entre los parecidos.
      const tally: Record<string, number> = {};
      mems.filter((m) => m.score >= 0.45).forEach((m) => {
        const s = String(m.subpartida);
        tally[s] = (tally[s] || 0) + m.score;
      });
      const dominante = Object.entries(tally).sort((a, b) => b[1] - a[1])[0];
      const usarMem = Boolean(dominante && mems[0] && mems[0].score >= 0.5);
      const code = usarMem ? dominante[0] : rf.subpartida ? String(rf.subpartida) : it.subpartida;
      const d = norm(code);
      const grp = grupos.get(d.slice(0, 6)) || [];
      const exact = grp.find((x) => x.c === d);
      const near = exact || grp.find((x) => x.c.startsWith(d.slice(0, 8))) || grp[0] || null;
      return {
        ...it,
        subpartida: code,
        fuente: usarMem ? "historial" : "ia",
        regla: usarMem ? "Historial" : rf.regla || it.regla || "",
        justificacion: usarMem
          ? `Según el historial de la agencia: producto igual o muy parecido ya clasificado en esta subpartida.`
          : rf.justificacion || it.justificacion || "",
        arancel_oficial: near ? near.d : null,
        ad_valorem: near ? near.adv : null,
        material: rf.material || "",
        verificar: usarMem ? false : Boolean(rf.verificar),
        exacto: !!exact,
      };
    });

    const restr = await fetchRestricciones(items.map((it) => dot(it.subpartida)));
    items = items.map((it) => ({ ...it, restriccion: restr.get(dot(it.subpartida)) || null }));

    return NextResponse.json({ cabecera, items });
  } catch {
    return NextResponse.json(
      { error: "El modelo de IA estuvo ocupado. Espera unos segundos e inténtalo de nuevo." },
      { status: 502 },
    );
  }
}
