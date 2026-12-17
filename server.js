// Servidor backend para Farm Brokers - Plataforma de Tasaciones

const express = require('express');
const app = express();

app.set('trust proxy', 1);   // Railway pasa la IP real del visitante en X-Forwarded-For
const proteccion = require('./proteccion');
proteccion.instalarCors(app);   // solo las paginas de Farm Brokers pueden llamar al servidor desde el navegador
app.use(express.json({ limit: '60mb' }));   // el informe viaja con sus imagenes en base64
// Usuarios individuales: si la peticion trae un token de sesion valido, queda en req.usuario
const auth = require('./auth');
app.use(auth.leerSesion);
// Proteccion: limite de peticiones y validacion de datos
proteccion.instalar(app);
app.use('/auth', auth.router);
app.use('/api/crm', require('./crm.cjs'));
app.use(require('./crm.cjs').cortos); // links cortos de fichas: fichas.farmbrokers.cl/f/<código>
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const SIMPLEAPI_KEY = process.env.SIMPLEAPI_KEY;
const SIMPLEAPI_URL = process.env.SIMPLEAPI_URL; // opcional: fija la ruta exacta
// API Gateway (apigateway.cl): catastro SII con los datos de inscripcion en el Conservador (fojas, numero, ano)
const APIGATEWAY_TOKEN = process.env.APIGATEWAY_TOKEN;
const PORT = process.env.PORT || 3000;

if (!ANTHROPIC_API_KEY) console.error('ERROR: Falta ANTHROPIC_API_KEY');
if (!SIMPLEAPI_KEY) console.warn('AVISO: Falta SIMPLEAPI_KEY (la busqueda por rol no funcionara)');

// Extrae el primer objeto JSON BALANCEADO de un texto (cuenta llaves, respeta strings/escapes).
// Mas robusto que un regex "primera { a ultima }": si el texto de Claude trae explicaciones
// antes/despues del JSON, o si el JSON tiene objetos/arreglos anidados, esto encuentra el
// cierre real del primer objeto en vez de agarrar basura hasta la ultima llave del texto.
// Distancia de edicion (Levenshtein) entre dos strings: cuantas letras hay que cambiar/
// agregar/quitar para pasar de una a la otra. Se usa para detectar errores de tipeo en
// nombres de comuna (ej. "OVLLE" vs "OVALLE" = 1 letra de diferencia) sin adivinar a ciegas.
function distanciaLevenshtein(a, b) {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      curr[j] = a[i - 1] === b[j - 1] ? prev[j - 1] : 1 + Math.min(prev[j], curr[j - 1], prev[j - 1]);
    }
    prev = curr;
  }
  return prev[n];
}

function extraerJSON(texto) {
  const limpio = String(texto || '').replace(/```json\s*/gi, '').replace(/```\s*/g, '');
  const inicio = limpio.indexOf('{');
  if (inicio === -1) return null;
  let profundidad = 0, dentroString = false, escapando = false;
  for (let i = inicio; i < limpio.length; i++) {
    const ch = limpio[i];
    if (escapando) { escapando = false; continue; }
    if (ch === '\\') { escapando = true; continue; }
    if (ch === '"') { dentroString = !dentroString; continue; }
    if (dentroString) continue;
    if (ch === '{') profundidad++;
    else if (ch === '}') {
      profundidad--;
      if (profundidad === 0) {
        const candidato = limpio.substring(inicio, i + 1);
        try { return JSON.parse(candidato); } catch (e) { return null; }
      }
    }
  }
  return null; // nunca cerro: la respuesta se corto (truncada por max_tokens u otra causa)
}

app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'Farm Brokers Tasacion API v81 (respaldo CIREN)', simpleapi: !!SIMPLEAPI_KEY });
});

// ── RESPALDO DE TASACIONES EN DISCO PERSISTENTE ─────────────────────────────
// Las tasaciones dejan de vivir solo en el navegador. Todo va protegido por una
// clave (FB_CLAVE en las variables de Railway): sin ella, nadie puede leer ni
// escribir tasaciones, que contienen nombres de propietarios y RUT.
const almacen = require('./almacen');
const FB_CLAVE = process.env.FB_CLAVE;
if (!FB_CLAVE) console.warn('AVISO: falta FB_CLAVE — el respaldo de tasaciones queda deshabilitado por seguridad');

// ── Fuentes externas: tiempo limite, reintento y aviso ─────────────────────
// Cada llamada a un servicio externo tiene un tiempo maximo segun la fuente. Si una fuente
// oficial (SII, CIREN, SIT Rural, DGA…) no responde o da error temporal, se reintenta una vez.
// Si falla igual, queda anotada y la respuesta de la ruta incluye "avisosFuentes", para que la
// plataforma muestre en pantalla que dato falto (y el informe se pueda generar igual).
const { AsyncLocalStorage } = require('async_hooks');
const alsFuentes = new AsyncLocalStorage();
const FUENTES = [
  // [nombre, patron del host, tiempo maximo (ms), reintentar ante error de servidor]
  ['SII', /simpleapi\.cl|catastral\.cl|sii\.cl/i, 25000, false],   // SimpleAPI cobra por consulta: solo se reintenta si no hubo conexion
  ['CIREN', /ciren\.cl/i, 40000, true],
  ['SITRURAL', /sitrural\.cl/i, 40000, true],
  ['DGA', /dga\.mop\.gob\.cl|dga\.cl/i, 30000, true],
  ['Distancias', /project-osrm\.org|nominatim\.openstreetmap\.org/i, 15000, true],
  ['Energia', /minenergia\.cl/i, 30000, true],
  ['Open-Meteo', /open-meteo\.com/i, 20000, true],
  ['Google Maps', /maps\.googleapis\.com/i, 20000, true],
];
const fuenteDe = (u) => FUENTES.find(([, re]) => re.test(u));
// Corte temporal POR CAPA: si una capa de SIT Rural no contesta a tiempo se omite solo esa capa por 10
// minutos; las demas (plantaciones, clasificacion fiscal…) se siguen consultando. SIT Rural completo se
// omite 2 minutos solo si falla su catalogo o 3 capas distintas seguidas.
const cortes = {}; // 'SITRURAL' o 'SITRURAL|capa' -> hora hasta la que se omite
let fallasSeguidasSit = 0;
const capaDe = (u) => { const m = String(u).match(/[?&]typeName=([^&]+)/i); return m ? decodeURIComponent(m[1]) : ''; };
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const reenviable = (b) => b == null || typeof b === 'string' || b instanceof URLSearchParams || Buffer.isBuffer(b);
const fetchOriginal = global.fetch;
global.fetch = async function (url, opciones) {
  const o = opciones || {};
  if (o.signal) return fetchOriginal(url, o);
  const u = String(url || '');
  // La generacion del informe con IA se demora legitimamente varios minutos y NO debe cortarse
  if (/api\.anthropic\.com/i.test(u)) return fetchOriginal(url, { ...o, signal: AbortSignal.timeout(o.timeoutMs || 600000) });
  const f = fuenteDe(u);
  if (!f) return fetchOriginal(url, { ...o, signal: AbortSignal.timeout(o.timeoutMs || 45000) });
  const [nombre, , ms, reintentarEstado] = f;
  const capaSit = nombre === 'SITRURAL' ? capaDe(u) : '';
  const claveCapa = 'SITRURAL|' + capaSit;
  if (nombre === 'SITRURAL' && cortes.SITRURAL > Date.now()) {
    anotarFuente(nombre, 'no esta respondiendo: se omitio para no dejar la plataforma esperando. Reintenta en unos minutos');
    throw new Error('SITRURAL no esta respondiendo (omitido por unos minutos)');
  }
  if (capaSit && cortes[claveCapa] > Date.now()) throw new Error('la capa ' + capaSit + ' no esta respondiendo (omitida por unos minutos)');
  // Una capa normal contesta en menos de 1 segundo; la capa completa de una comuna puede tardar mas
  const limite = o.timeoutMs || (capaSit && !/maxFeatures=6000/.test(u) ? 15000 : ms);
  const intentos = reenviable(o.body) ? 2 : 1;
  let ultimoError = null;
  for (let i = 0; i < intentos; i++) {
    try {
      const r = await fetchOriginal(url, { ...o, signal: AbortSignal.timeout(limite) });
      if (nombre === 'SITRURAL' && r.ok) fallasSeguidasSit = 0;
      const temporal = [429, 502, 503, 504].includes(r.status);
      if (!temporal || !reintentarEstado || i === intentos - 1) {
        if (temporal || r.status >= 500) anotarFuente(nombre, r.status === 429 ? 'limite de consultas alcanzado (error 429)' : `respondio con error ${r.status}`);
        return r;
      }
    } catch (e) {
      ultimoError = e;
      if (nombre === 'SITRURAL' && /timeout|abort/i.test(String(e.name || e.message))) {
        if (capaSit) { cortes[claveCapa] = Date.now() + 10 * 60 * 1000; fallasSeguidasSit += 1; }
        if (!capaSit || fallasSeguidasSit >= 3) { cortes.SITRURAL = Date.now() + 2 * 60 * 1000; fallasSeguidasSit = 0; }
        anotarFuente(nombre, capaSit ? 'una de sus capas no respondio a tiempo (' + (((cacheSitrural.capas || []).find(c => c.n === capaSit) || {}).t || capaSit) + ')' : 'no respondio a tiempo');
        throw e;
      }
    }
    if (i < intentos - 1) await esperar(1500);
  }
  anotarFuente(nombre, ultimoError && /timeout|abort/i.test(String(ultimoError.name || ultimoError.message)) ? 'no respondio a tiempo (se reintento 1 vez)' : 'no se pudo conectar (se reintento 1 vez)');
  throw ultimoError || new Error(`${nombre} no respondio`);
};
function anotarFuente(fuente, detalle) {
  const st = alsFuentes.getStore();
  console.warn(`[fuente] ${fuente}: ${detalle}`);
  if (st && !st.avisos.some((a) => a.fuente === fuente)) st.avisos.push({ fuente, detalle });
}
app.use((req, res, next) => {
  const st = { avisos: [] };
  const json = res.json.bind(res);
  res.json = (b) => (st.avisos.length && b && typeof b === 'object' && !Array.isArray(b) && !b.avisosFuentes ? json({ ...b, avisosFuentes: st.avisos }) : json(b));
  alsFuentes.run(st, next);
});

// ── Proteccion de los endpoints de datos ───────────────────────────────────
// El backend queda expuesto en internet: sin esto, cualquiera con la URL puede
// consumir la cuota de SimpleAPI y consultar propietarios y RUT.
// Rutas publicas: solo la raiz (estado del servicio).
const RUTAS_PUBLICAS = ['/'];
// Acceso: usuario con sesion (correo y contrasena) o, mientras se permita, la clave antigua del equipo
function claveAntiguaOk(req) {
  if (!FB_CLAVE || !auth.claveAntiguaPermitida()) return false;
  const dada = req.get('X-FB-Clave') || (req.body && req.body.clave) || req.query.clave || '';
  return String(dada) === String(FB_CLAVE);
}
app.use((req, res, next) => {
  if (req.method === 'GET' && RUTAS_PUBLICAS.includes(req.path)) return next();
  if (req.method === 'OPTIONS') return next();
  if (req.usuario) return next();
  if (!FB_CLAVE && !auth.hayUsuarios()) return next();   // sin clave ni usuarios configurados, se comporta como antes
  if (claveAntiguaOk(req)) return next();
  if (req.sesionInvalida) return res.status(401).json({ error: 'Tu sesion vencio. Vuelve a entrar con tu correo y contrasena.', sesion: 'vencida' });
  return res.status(401).json({ error: 'Acceso no autorizado. Entra con tu correo y contrasena.', sesion: 'requerida' });
});

function claveOk(req, res) {
  if (req.usuario) return true;
  if (!FB_CLAVE) { res.status(503).json({ error: 'El respaldo no esta configurado en el servidor (falta FB_CLAVE).' }); return false; }
  if (!claveAntiguaOk(req)) { res.status(401).json({ error: 'Clave incorrecta o sesion vencida.' }); return false; }
  return true;
}
const quienEs = (req) => (req.usuario ? req.usuario.nombre : 'Clave del equipo');

app.post('/almacen-estado', (req, res) => {   // POST: la clave viaja en la cabecera, no en la URL
  if (!claveOk(req, res)) return;
  try { res.json({ ok: true, ...almacen.estado() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/tasacion-guardar', (req, res) => {
  if (!claveOk(req, res)) return;
  try {
    const { id, nombre, datos } = req.body || {};
    if (!id || !datos) return res.status(400).json({ error: 'Faltan id o datos de la tasacion' });
    res.json({ ok: true, ...almacen.guardar(id, nombre, datos, quienEs(req)) });
  } catch (e) { res.status(500).json({ error: 'No se pudo guardar: ' + e.message }); }
});

app.post('/tasaciones', (req, res) => {
  if (!claveOk(req, res)) return;
  try { res.json({ ok: true, tasaciones: almacen.listar() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/tasacion-abrir', (req, res) => {
  if (!claveOk(req, res)) return;
  try {
    const r = almacen.obtener((req.body || {}).id);
    if (!r) return res.status(404).json({ error: 'No existe esa tasacion en el respaldo.' });
    res.json({ ok: true, registro: r });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/tasacion-borrar', (req, res) => {
  if (!claveOk(req, res)) return;
  try { res.json({ ok: almacen.borrar((req.body || {}).id) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/correlativo', (req, res) => {
  if (!claveOk(req, res)) return;
  try { res.json({ ok: true, numero: almacen.siguienteCorrelativo() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────── GENERAR INFORME (IA) ───────────────────────────
// ── Leyenda oficial de una capa de CIREN ───────────────────────────────────
// Devuelve las etiquetas y colores tal como los publica el servicio, para
// dibujarlas junto al plano. Asi el informe explica que significa cada color
// sin que la plataforma invente ninguna equivalencia.
// Vacia el catalogo de SIT Rural guardado en memoria (para recargarlo sin reiniciar)
app.post('/sitrural-recargar', (req, res) => {
  cacheSitrural.capas = null; cacheSitrural.desde = 0; Object.keys(cortes).forEach(k => delete cortes[k]);
  res.json({ ok: true, nota: 'Catalogo de SIT Rural vaciado: el proximo Suelos Auto lo descargara de nuevo.' });
});

app.post('/leyenda-ciren', async (req, res) => {
  try {
    const { servicio, capaId } = req.body || {};
    if (!servicio) return res.status(400).json({ error: 'Falta el servicio' });
    const url = CIREN_BASE + '/' + servicio + '/MapServer/legend?f=json';
    const r = await fetch(url);
    if (!r.ok) return res.status(502).json({ error: 'CIREN respondio ' + r.status });
    const j = await r.json();
    const capas = (j.layers || []).filter(L => capaId === undefined || capaId === null || L.layerId === capaId);
    const entradas = [];
    capas.forEach(L => (L.legend || []).forEach(e => {
      if (e.label && String(e.label).trim()) {
        entradas.push({ etiqueta: String(e.label).trim(), img: e.imageData || null, tipo: e.contentType || 'image/png' });
      }
    }));
    res.json({ ok: true, capa: (capas[0] || {}).layerName || null, entradas: entradas.slice(0, 40) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Informe en Word NATIVO (.docx) ──────────────────────────────────────────
// El frontend serializa el informe ya renderizado en bloques simples
// (seccion, subtitulo, parrafo, tabla, imagen, lista...) y aqui se arman como
// elementos nativos de Word. Antes se enviaba el HTML renombrado .doc, que
// Word abria pero desarmaba: este endpoint entrega un .docx de verdad.
app.post('/generar-word', async (req, res) => {
  try {
    const { bloques, meta } = req.body || {};
    if (!Array.isArray(bloques) || !bloques.length) {
      return res.status(400).json({ error: 'No se recibieron bloques del informe' });
    }
    const { generarDocx } = require('./wordgen');
    const buffer = await generarDocx(bloques, meta || {});
    const nombre = 'Informe_Tasacion_' +
      String((meta && (meta.numTasacion || meta.predioNombre)) || 'FarmBrokers')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-')
        .replace(/^-|-$/g, '') + '.docx';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', 'attachment; filename="' + nombre + '"');
    res.setHeader('X-Nombre-Archivo', nombre);
    res.send(buffer);
  } catch (e) {
    console.error('generar-word error:', e);
    res.status(500).json({ error: 'No se pudo generar el Word: ' + e.message });
  }
});

app.post('/generar-informe', async (req, res) => {
  try {
    const datos = req.body;
    if (!datos.predioNombre) return res.status(400).json({ error: 'Falta el nombre del predio' });

    const instruccion = `Eres tasador agricola experto de Farm Brokers Chile. Con los datos del predio a continuacion, redacta textos profesionales en espanol para un Informe de Tasacion.

DATOS DEL PREDIO:
PREDIO: ${datos.predioNombre}
ROLES SII DEL PREDIO (${(datos.roles || []).length} rol(es) — el predio es el CONJUNTO de todos): ${(datos.roles || []).map(r => r.rol + ' de ' + (r.comuna||'') + ((r.datos&&r.datos.nombrePano)?' ("' + r.datos.nombrePano + '")':'') + ((r.datos&&r.datos.superfSII)?', ' + r.datos.superfSII + ' ha SII':'') + ((r.datos&&r.datos.avaluoFiscal)?', avaluo $' + r.datos.avaluoFiscal:'') + ((r.datos&&(r.datos.sinCatastroRural||r.datos.noAgricola))?' [rol sin poligono en el catastro rural CIREN: sin analisis automatico de suelos. NO afirmar que sea urbano ni no agricola]':'')).join(' | ')}
COMUNA: ${datos.roles?.[0]?.comuna || ''} | PROVINCIA: ${datos.provincia} | REGION: ${datos.region}
LOCALIDAD: ${datos.localidad}
PROPIETARIO: ${(datos.roles || []).map(r => r.datos?.propietario).filter(Boolean).join(', ')}
AVALUO TOTAL: $${datos.avaluoTotal || 0} | UF BASE: ${datos.ufBase}
SUPERFICIES: Titulos ${datos.superfTitulos} ha, SII ${datos.superfSIITotal} ha, Google Earth ${datos.superfGoogleEarth} ha
SUELOS: ${datos.suelosDetalle || ("Clase I " + datos.c1 + " ha, II " + datos.c2 + " ha, III " + datos.c3 + " ha, IV " + datos.c4 + " ha")}
CLASIFICACION SII (fiscal, base del avaluo — puede diferir de la agrologica): ${datos.clasesSIITxt || "sin desglose fiscal disponible"}
SERIE: ${datos.seriesSuelo} | PENDIENTE: ${datos.pendiente} | DRENAJE: ${datos.drenaje}
PLANTACIONES FRUTALES (catastro CIREN): ${datos.plantacionesTxt || "sin plantaciones registradas en el catastro fruticola"}
AGUA: ${datos.recursosHidricosTxt || (datos.cn1 ? datos.cn1 + ' (' + datos.ca1 + ' acciones, ' + datos.cq1 + ' l/s)' : 'sin derechos de agua informados')}
PLANTACIONES: ${datos.plantacionDesc} (${datos.plantacionHas} ha)
CONSTRUCCIONES: ${datos.construcciones}
COORDENADAS: ${datos.coordLat} S, ${datos.coordLon} O | DISTANCIA SANTIAGO: ${datos.distSantiago} km | DISTANCIA CENTRO COMUNAL: ${datos.distComuna || "no informada"}
ACCESO: ${datos.acceso}
ALTITUD: ${datos.altitud || "no informada"} m.s.n.m. | DATOS CLIMATICOS MEDIDOS: ${datos.climaTxt || "sin datos medidos"}
USO ACTUAL DEL SUELO (CONAF): ${datos.usosResumen || "sin datos"}
INSTRUCCIONES DEL TASADOR PARA LAS CONCLUSIONES: ${datos.guiaConclusion || "ninguna"}
ZONA DE ESCASEZ HIDRICA: ${datos.escasezTxt || "sin decreto vigente detectado"}
CONCESIONES MINERAS SOBRE EL PREDIO (Sernageomin): ${datos.catastroMineroTxt || "no consultado"}

Responde UNICAMENTE con un objeto JSON valido (sin markdown, sin bloques de codigo, sin texto antes ni despues), con exactamente estos 10 campos de texto:
- resumen: 2-3 oraciones breves describiendo el predio, ubicacion y uso actual. Si son varios roles, describe el predio como una unidad compuesta por esos paños
- ubicacion: 1-2 oraciones con coordenadas, distancia a Santiago y acceso
- titulos: 1 parrafo breve sobre inscripcion y deslindes
- topografia: 2 oraciones estimando la composicion del relieve en porcentajes aproximados a partir de las clases de suelo (Clases I a III = sectores planos; IV = lomajes suaves; VI = laderas; VII y VIII = cerros y quebradas). Estilo: "Predio compuesto en un 80% por cerros y quebradas, un 13% por laderas y un 7% por sectores de lomaje suave."
- suelos: 1 parrafo breve sobre clasificacion de suelos. Si existen la clasificacion agrologica (CIREN/SIT Rural) y la CLASIFICACION SII fiscal y difieren, menciona AMBAS con sus cifras y aclara que la fiscal es la registrada por el SII para el avaluo y la agrologica la del estudio de suelos; nunca las mezcles como si fueran una sola
- ciren: 1 parrafo breve con caracteristicas de la serie de suelo
- usoActual: 2 oraciones breves describiendo la composicion del uso actual del suelo segun el catastro CONAF (que uso domina, que implica para el predio)
- clima: 1 parrafo sobre el clima de la zona. Si hay DATOS CLIMATICOS medidos, usalos como base (cifras reales del punto del predio) en vez de generalidades
- hidrico: 1 parrafo breve sobre derechos de aprovechamiento de aguas. NUNCA menciones valores monetarios de los derechos (esos van solo en la tabla de valorizacion). Si la zona esta bajo decreto de escasez hidrica, menciona la advertencia y la necesidad de monitorear caudales
- conclusiones: 2 parrafos breves de conclusiones profesionales de tasacion. Si el predio tiene VARIOS roles, la conclusion SIEMPRE abarca el conjunto completo (superficie total, plantaciones de todos los paños) y menciona cada rol con su nombre de paño si existe. Si hay INSTRUCCIONES DEL TASADOR, siguelas estrictamente como enfoque principal de la conclusion

Manten cada campo conciso. El JSON completo debe ser valido y estar bien cerrado.`;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 2500,
        messages: [{ role: 'user', content: instruccion }]
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error('Anthropic API error:', response.status, errText);
      return res.status(502).json({ error: 'Error de la API de Claude', detail: errText });
    }

    const data = await response.json();
    const text = (data.content || []).map(c => c.text || '').join('').trim();
    console.log('Respuesta IA (500 chars):', text.substring(0, 500));

    const match = text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim().match(/\{[\s\S]*\}/);
    if (!match) return res.status(500).json({ error: 'Respuesta de IA no contenia JSON valido', raw: text.substring(0, 1000) });

    let ia;
    try { ia = JSON.parse(match[0]); }
    catch (e) { return res.status(500).json({ error: 'JSON de IA mal formado: ' + e.message, raw: match[0].substring(0, 1000) }); }

    res.json({ ia });
  } catch (err) {
    console.error('Error en /generar-informe:', err);
    res.status(500).json({ error: err.message });
  }
});

// ──────────────── BUSQUEDA DE PROPIETARIO POR ROL (IA + busqueda web) ────────────────
// Usa el modelo con busqueda web activada para encontrar el "Rol de Avaluos" oficial
// que publican las municipalidades (el mismo tipo de documento SII/gobierno que se uso
// para verificar Mahuidanche y El Portal). NUNCA se usa como dato final: siempre queda
// marcado como "verificar manualmente" y siempre se exige la URL fuente para poder revisarlo.
app.post('/buscar-propietario', async (req, res) => {
  try {
    const { rol, comuna, region } = req.body || {};
    if (!rol || !comuna) return res.status(400).json({ ok: false, mensaje: 'Falta rol o comuna.' });
    if (!ANTHROPIC_API_KEY) return res.status(500).json({ ok: false, mensaje: 'Falta ANTHROPIC_API_KEY en el servidor.' });

    const prompt = `Necesito identificar al propietario de un predio agrícola en Chile a partir de documentos PUBLICOS OFICIALES, y si es una EMPRESA, tambien su RUT.

Rol de avalúo: ${rol}
Comuna: ${comuna}
Región: ${region || '(no especificada)'}

PASO 1 — Propietario:
Busca el documento oficial "Rol de Avalúos y Contribuciones Bienes Raíces Agrícolas" (o "Rol de Avalúo") que la Municipalidad de ${comuna}, o en su defecto el SII, publica en su sitio web (normalmente un PDF). Ese documento lista, por cada rol, el nombre del propietario y el nombre o dirección del predio.

Encuentra dentro de ese documento la línea EXACTA correspondiente al rol ${rol}. Debes encontrar el numero de rol EXACTO, no uno parecido.

Reglas estrictas para el Paso 1:
- Solo usa fuentes gubernamentales o municipales oficiales (municipalidad.cl, sii.cl) para el propietario y nombre del predio.
- Extrae el nombre del propietario y el nombre del predio TAL COMO aparecen en el documento, sin corregir ni completar nada.
- Si NO encuentras el documento, o no encuentras la linea exacta de ese rol, responde que no se encontro. Nunca inventes ni "completes" un nombre parecido.

PASO 2 — RUT (SOLO si el propietario encontrado en el Paso 1 es una EMPRESA):
IMPORTANTE: los documentos municipales suelen truncar el nombre del propietario a ~25 caracteres. Un nombre que empieza con "AGRICOLA" casi siempre es una empresa aunque el sufijo "Limitada"/"SpA" haya quedado cortado por el ancho de columna del PDF — trátalo como empresa igual, e intenta encontrar su razón social COMPLETA (con el sufijo legal) en el directorio de empresas antes de buscar el RUT.

Si el nombre del propietario corresponde claramente a una empresa (empieza con "Agricola", o contiene "Limitada", "Ltda", "S.A.", "SpA", "Sociedad", "EIRL", "Comercial", "Inmobiliaria", "Inversiones", etc.), busca su RUT en directorios chilenos de empresas que agreguen datos oficiales (por ejemplo portalchile.org, u otros que citen como fuente al SII/INAPI/Mercado Publico/CMF).

Reglas estrictas para el Paso 2:
- Solo entrega el RUT si encuentras una coincidencia EXACTA e INEQUIVOCA de la razón social completa (no una empresa con nombre parecido).
- Si existen varias empresas con nombres similares, o no hay coincidencia exacta y clara, deja el RUT vacío y explica la ambiguedad en notaIncertidumbre.
- Si el propietario es una PERSONA NATURAL (nombre de persona, no una razón social de empresa), NO busques su RUT bajo ninguna circunstancia: por privacidad, ese dato SIEMPRE debe completarlo el tasador manualmente. Deja rut vacio en ese caso.
- Nunca calcules ni inventes un RUT ni su dígito verificador: solo repórtalo si lo viste literalmente en una fuente real.

Responde EXCLUSIVAMENTE con un JSON (sin texto antes ni despues, sin \`\`\`), con esta forma exacta:
{"encontrado":true|false,"propietario":"...","nombrePredio":"...","fuenteUrl":"...","fuenteNombre":"...","fechaDocumento":"...","esEmpresa":true|false,"rut":"...","rutFuenteUrl":"...","rutFuenteNombre":"...","notaIncertidumbre":"..."}

Si encontrado es false, deja los demas campos como "" o false.
"notaIncertidumbre" es para que menciones cualquier duda (ej. "hay otra empresa con nombre muy similar", "el documento es de 2018 y podria estar desactualizado", "no se encontro coincidencia exacta de RUT").`;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1800,
        messages: [{ role: 'user', content: prompt }],
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 10 }]
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error('Anthropic API error (buscar-propietario):', response.status, errText);
      return res.status(502).json({ ok: false, mensaje: 'Error de la API de Claude al buscar.', detail: errText.substring(0, 500) });
    }

    const data = await response.json();
    // El texto final puede venir repartido en varios bloques (busquedas intermedias + respuesta final)
    const texto = (data.content || []).filter(b => b.type === 'text').map(b => b.text || '').join('\n').trim();
    // Fuentes que el modelo efectivamente consulto (para mostrar trazabilidad aunque el JSON falle)
    const fuentesConsultadas = (data.content || [])
      .filter(b => b.type === 'web_search_tool_result')
      .flatMap(b => (Array.isArray(b.content) ? b.content : []))
      .map(r => r && r.url).filter(Boolean);

    const resultado = extraerJSON(texto);
    if (!resultado) {
      return res.json({ ok: false, mensaje: 'La busqueda no devolvio una respuesta interpretable (o se corto por longitud). Verifica manualmente.', fuentesConsultadas });
    }

    if (!resultado.encontrado) {
      return res.json({ ok: true, encontrado: false,
        mensaje: 'No se encontro un documento oficial con el rol exacto ' + rol + ' en ' + comuna + '. Completa el propietario manualmente.',
        fuentesConsultadas });
    }

    // ── Segunda capa de seguridad (no depender solo del prompt): ──
    // solo se entrega RUT si el nombre del propietario realmente PARECE una empresa.
    // Si no calza el patron, se descarta el RUT aunque el modelo lo haya devuelto.
    const propietarioTxt = String(resultado.propietario || '');
    const pareceEmpresa = /\bLIMITADA\b|\bLTDA\b|\bS\.?A\.?\b|\bSPA\b|\bSOCIEDAD\b|\bEIRL\b|\bCOMERCIAL\b|^AGRICOLA\b|\bINMOBILIARIA\b|\bINVERSIONES\b|\bFORESTAL\b|\bFRUTICOLA\b|\bCONSTRUCTORA\b|\bTRANSPORTES\b/i.test(propietarioTxt);
    const rutSeguro = pareceEmpresa ? String(resultado.rut || '').trim() : '';
    const rutDescartadoPorPersona = !pareceEmpresa && String(resultado.rut || '').trim() !== '';

    return res.json({
      ok: true, encontrado: true,
      propietario: propietarioTxt.trim(),
      nombrePredio: String(resultado.nombrePredio || '').trim(),
      fuenteUrl: String(resultado.fuenteUrl || '').trim(),
      fuenteNombre: String(resultado.fuenteNombre || '').trim(),
      fechaDocumento: String(resultado.fechaDocumento || '').trim(),
      rut: rutSeguro,
      rutFuenteUrl: rutSeguro ? String(resultado.rutFuenteUrl || '').trim() : '',
      rutFuenteNombre: rutSeguro ? String(resultado.rutFuenteNombre || '').trim() : '',
      notaIncertidumbre: String(resultado.notaIncertidumbre || '').trim() + (rutDescartadoPorPersona ? ' (Se descartó un RUT devuelto por la búsqueda porque el propietario parece persona natural: ese dato queda siempre manual.)' : ''),
      fuentesConsultadas
    });
  } catch (err) {
    console.error('Error en /buscar-propietario:', err);
    res.status(500).json({ ok: false, mensaje: 'Error del servidor: ' + err.message });
  }
});

// ──────────────── BUSQUEDA POR ROL VIA SIMPLEAPI (Mapas SII) ────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function intentar(url, opts, debug, label) {
  try {
    const r = await fetch(url, opts);
    const body = await r.text();
    debug.push({ label, url, metodo: opts.method || 'GET', status: r.status, snippet: body.substring(0, 800) });
    let json = null;
    try { json = JSON.parse(body); } catch (e) {}
    if (json && typeof json === 'object') { json.__status = r.status; return json; }
    return null;
  } catch (e) {
    debug.push({ label, url, error: e.message });
    return null;
  }
}

// ──────────────── CONSULTA PUNTUAL A INIA (IA + busqueda web, un cultivo a la vez) ────────────────
// Busca en publicaciones OFICIALES de INIA (biblioteca.inia.cl, inia.cl) recomendaciones
// tecnicas para un cultivo especifico en una zona especifica. Es una consulta puntual,
// a pedido: nunca se ejecuta automaticamente en cada informe. Siempre exige fuente citable
// y se presenta como informativa, no como sustituto de asesoria agronomica en terreno.
app.post('/consultar-inia', async (req, res) => {
  try {
    const { cultivo, comuna, region, contexto } = req.body || {};
    if (!cultivo) return res.status(400).json({ ok: false, mensaje: 'Falta indicar el cultivo a consultar.' });
    if (!ANTHROPIC_API_KEY) return res.status(500).json({ ok: false, mensaje: 'Falta ANTHROPIC_API_KEY en el servidor.' });

    const prompt = `Necesito informacion tecnica AGRONOMICA OFICIAL sobre el cultivo de "${cultivo}" en Chile, para una zona especifica.

Comuna: ${comuna || '(no especificada)'}
Región: ${region || '(no especificada)'}
${contexto ? 'Contexto adicional del predio (suelo/clima ya medidos): ' + contexto : ''}

Busca en publicaciones OFICIALES de INIA (Instituto de Investigaciones Agropecuarias de Chile): boletines tecnicos, informativos, "Tierra Adentro", estudios de zonificación agroclimática, o el sitio del centro regional INIA correspondiente a esa región (por ejemplo INIA Rayentué para O'Higgins, INIA La Platina para Metropolitana, etc.), disponibles en biblioteca.inia.cl o inia.cl.

Busca especificamente:
- Si INIA recomienda o ha estudiado este cultivo para esa zona/región.
- Variedades recomendadas por INIA para la zona, si las hay.
- Requerimientos agroclimáticos que INIA reporte (horas frío, riesgo de helada, tipo de suelo) para este cultivo.
- Cualquier boletín técnico o informativo relevante.

Reglas estrictas:
- Solo usa fuentes de inia.cl o biblioteca.inia.cl. No inventes recomendaciones ni cites estudios que no puedas encontrar realmente.
- Si no encuentras informacion especifica de INIA para esta combinacion cultivo+zona, dilo claramente: no completes con conocimiento general no verificado como si fuera de INIA.
- Cita SIEMPRE la URL de la fuente especifica que uses (no solo la portada de inia.cl).

Responde EXCLUSIVAMENTE con un JSON (sin texto antes ni despues, sin \`\`\`), con esta forma exacta:
{"encontrado":true|false,"resumen":"...","variedadesRecomendadas":"...","requerimientos":"...","fuenteUrl":"...","fuenteNombre":"...","fechaPublicacion":"..."}

Si encontrado es false, deja los demas campos como "".
"resumen" debe ser un parrafo breve (3-5 lineas) parafraseado, no una copia literal del texto original.`;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1800,
        messages: [{ role: 'user', content: prompt }],
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }]
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error('Anthropic API error (consultar-inia):', response.status, errText);
      return res.status(502).json({ ok: false, mensaje: 'Error de la API de Claude al consultar.', detail: errText.substring(0, 500) });
    }

    const data = await response.json();
    const texto = (data.content || []).filter(b => b.type === 'text').map(b => b.text || '').join('\n').trim();
    const fuentesConsultadas = (data.content || [])
      .filter(b => b.type === 'web_search_tool_result')
      .flatMap(b => (Array.isArray(b.content) ? b.content : []))
      .map(r => r && r.url).filter(Boolean);

    const resultado = extraerJSON(texto);
    if (!resultado) {
      return res.json({ ok: false, mensaje: 'La consulta no devolvio una respuesta interpretable (o se corto por longitud).', fuentesConsultadas });
    }

    if (!resultado.encontrado) {
      return res.json({ ok: true, encontrado: false,
        mensaje: 'No se encontró información específica de INIA para "' + cultivo + '" en esta zona. Prueba con el nombre del cultivo en español simple, o consulta directamente con el centro regional INIA correspondiente.',
        fuentesConsultadas });
    }

    // Solo se acepta como fuente valida un dominio de INIA (segunda capa de seguridad, no depender solo del prompt)
    const fuenteUrl = String(resultado.fuenteUrl || '').trim();
    const fuenteValida = /(^|\.)inia\.cl(\/|$)/i.test(fuenteUrl.replace(/^https?:\/\//, ''));
    if (!fuenteValida) {
      return res.json({ ok: true, encontrado: false,
        mensaje: 'La búsqueda no encontró una fuente oficial de inia.cl verificable para esta consulta.',
        fuentesConsultadas });
    }

    return res.json({
      ok: true, encontrado: true,
      resumen: String(resultado.resumen || '').trim(),
      variedadesRecomendadas: String(resultado.variedadesRecomendadas || '').trim(),
      requerimientos: String(resultado.requerimientos || '').trim(),
      fuenteUrl, fuenteNombre: String(resultado.fuenteNombre || '').trim(),
      fechaPublicacion: String(resultado.fechaPublicacion || '').trim(),
      fuentesConsultadas
    });
  } catch (err) {
    console.error('Error en /consultar-inia:', err);
    res.status(500).json({ ok: false, mensaje: 'Error del servidor: ' + err.message });
  }
});

// ──────────────── INFRAESTRUCTURA ELECTRICA CERCANA (ArcGIS publico Min. Energia) ────────────────
// Consulta el servicio geografico PUBLICO del Ministerio de Energia (IDE_ENERGIA) y calcula
// la distancia real desde el punto del predio a la linea de transmision y a la subestacion
// mas cercanas. Esto es una MEDICION GEOGRAFICA real (no requiere cuenta ni clave), pero
// NO equivale a "capacidad disponible para inyectar energia": eso depende de estudios de
// capacidad que publican las distribuidoras y el Coordinador Electrico Nacional, y no es
// un dato que se pueda derivar de la distancia. Esto se aclara siempre en la respuesta.
const ENERGIA_ARCGIS = 'https://arcgis2.minenergia.cl/public/rest/services/IDE_ENERGIA/IDE_2019/FeatureServer';
app.post('/energia-cercana', async (req, res) => {
  const debug = [];
  try {
    const { lat, lon } = req.body || {};
    const latN = parseFloat(String(lat || '').replace(',', '.'));
    const lonN = parseFloat(String(lon || '').replace(',', '.'));
    if (!isFinite(latN) || !isFinite(lonN)) return res.status(400).json({ ok: false, mensaje: 'Faltan coordenadas del predio (lat/lon).' });

    // Radio de busqueda: se amplia progresivamente si no encuentra nada cerca (predios rurales
    // pueden estar lejos de la red). 15 km -> 40 km -> 80 km.
    const radios = [15000, 40000, 80000];
    const capas = [
      { id: 8, nombre: 'Línea de Transmisión', campo: 'lineaTransmision' },
      { id: 9, nombre: 'Subestación', campo: 'subestacion' }
    ];
    const resultado = {};

    for (const capa of capas) {
      let encontrado = null;
      for (const radio of radios) {
        try {
          const url = ENERGIA_ARCGIS + '/' + capa.id + '/query?f=json&geometry=' + lonN + ',' + latN +
            '&geometryType=esriGeometryPoint&inSR=4326&spatialRel=esriSpatialRelIntersects' +
            '&distance=' + radio + '&units=esriSRUnit_Meter&outFields=*&returnGeometry=true&outSR=4326';
          const r = await fetch(url, { timeout: 15000 });
          const j = await r.json();
          debug.push({ capa: capa.nombre, radio, status: r.status, features: j && j.features ? j.features.length : 0, error: j && j.error });
          if (j && Array.isArray(j.features) && j.features.length) {
            // Calcular distancia real a cada feature encontrada y quedarse con la mas cercana
            let mejor = null;
            j.features.forEach(f => {
              try {
                const punto2 = turf.point([lonN, latN]);
                let dKm = null;
                if (f.geometry && Array.isArray(f.geometry.paths)) {
                  // Cada "path" es un segmento de linea: se mide la distancia a cada uno y se toma la minima
                  f.geometry.paths.forEach(path => {
                    if (!path || path.length < 2) return;
                    try {
                      const d = turf.pointToLineDistance(punto2, turf.lineString(path), { units: 'kilometers' });
                      if (dKm === null || d < dKm) dKm = d;
                    } catch (eL) {}
                  });
                } else if (f.geometry && Array.isArray(f.geometry.rings)) {
                  f.geometry.rings.forEach(ring => {
                    if (!ring || ring.length < 3) return;
                    try {
                      const d = turf.pointToLineDistance(punto2, turf.lineString([...ring, ring[0]]), { units: 'kilometers' });
                      if (dKm === null || d < dKm) dKm = d;
                    } catch (eL) {}
                  });
                } else if (f.geometry && f.geometry.x !== undefined) {
                  dKm = turf.distance(punto2, turf.point([f.geometry.x, f.geometry.y]), { units: 'kilometers' });
                }
                if (dKm === null || isNaN(dKm)) return;
                if (!mejor || dKm < mejor.distanciaKm) mejor = { distanciaKm: Math.round(dKm * 100) / 100, atributos: f.attributes || {} };
              } catch (eF) {}
            });
            if (mejor) { encontrado = mejor; break; }
          }
        } catch (eR) { debug.push({ capa: capa.nombre, radio, error: eR.message }); }
      }
      resultado[capa.campo] = encontrado
        ? { distanciaKm: encontrado.distanciaKm, nombre: encontrado.atributos.Nombre || encontrado.atributos.NOMBRE || encontrado.atributos.name || '', voltaje: encontrado.atributos.Tension || encontrado.atributos.TENSION || encontrado.atributos.voltage || '' }
        : null;
    }

    res.json({
      ok: true,
      lineaTransmision: resultado.lineaTransmision,
      subestacion: resultado.subestacion,
      nota: 'La distancia es una medición geográfica real. NO indica si esa línea o subestación tiene capacidad disponible para inyectar energía: eso requiere consultar los estudios de capacidad de la distribuidora o del Coordinador Eléctrico Nacional (coordinador.cl).',
      fuente: 'Ministerio de Energía — Infraestructura Energética (IDE_ENERGIA), servicio público arcgis2.minenergia.cl',
      debug
    });
  } catch (err) {
    console.error('Error en /energia-cercana:', err);
    res.status(500).json({ ok: false, mensaje: 'Error del servidor: ' + err.message, debug });
  }
});

// ──────────────── CONSULTA NORMATIVA: USO DE SUELO PARA PANELES SOLARES (IA + busqueda web) ────────────────
// Pregunta REGULATORIA, no tecnica: si el suelo agricola de este predio permite instalar
// paneles solares. Se responde SOLO citando fuentes oficiales reales (SEC, CNE, Ministerio
// de Energia, SAG, o el Plan Regulador de la comuna). Nunca se infiere una regla generica
// desde la clase de suelo: eso seria inventar un criterio legal no verificado.
app.post('/consultar-normativa-solar', async (req, res) => {
  try {
    const { comuna, region, claseSuelo } = req.body || {};
    if (!comuna) return res.status(400).json({ ok: false, mensaje: 'Falta la comuna del predio.' });
    if (!ANTHROPIC_API_KEY) return res.status(500).json({ ok: false, mensaje: 'Falta ANTHROPIC_API_KEY en el servidor.' });

    const prompt = `Necesito saber si un predio agrícola en Chile puede destinarse a la instalación de paneles solares (proyecto fotovoltaico), desde el punto de vista NORMATIVO/REGULATORIO.

Comuna: ${comuna}
Región: ${region || '(no especificada)'}
${claseSuelo ? 'Clase de capacidad de uso del suelo (CIREN): ' + claseSuelo : ''}

Busca en fuentes OFICIALES chilenas: SAG (permisos para construcciones ajenas a la agricultura en área rural), Superintendencia de Electricidad y Combustibles (SEC), Comisión Nacional de Energía (CNE), Ministerio de Energía, Servicio de Evaluación Ambiental (SEIA), o el Plan Regulador Comunal de esa comuna si es pertinente.

Busca específicamente si existe alguna restricción o trámite requerido para instalar proyectos fotovoltaicos en suelo de uso agrícola en Chile.

Reglas estrictas sobre las fuentes:
- Solo usa fuentes gubernamentales oficiales (.gob.cl, .cl de organismos públicos). No inventes una regla genérica no verificada.
- Si no encuentras normativa específica, dilo claramente. NO derives una conclusión de "sí" o "no" a partir de la clase de suelo por tu cuenta: eso sería un criterio inventado, no verificado.
- Cita cada fuente real que uses, con su URL exacta.

Reglas estrictas sobre CÓMO REDACTAR la respuesta — esto es MUY IMPORTANTE porque lo va a leer una persona sin formación legal, que necesita entenderlo a la primera lectura, no un abogado:
- NO uses lenguaje legal, ni cites artículos de ley por número dentro del texto, ni encadenes fuentes dentro de la misma oración (nada de "según el Art. 55° de la LGUC y la Circular N°296...").
- Escribe como si le explicaras la situación a un colega en una conversación: frases cortas, directas, sin tecnicismos innecesarios.
- Estructura la respuesta en dos partes separadas: (1) un resumen breve de la situación en 2-4 frases simples, y (2) un listado de pasos concretos y accionables que la persona debe seguir en la práctica, en orden.
- Los nombres de trámites o instituciones sí puedes mencionarlos (ej. "SAG", "permiso IFC"), pero explica en una frase simple qué es cada uno la primera vez que lo nombras.
- Todas las referencias legales (números de ley, circulares, artículos) van SOLO en el arreglo de fuentes, nunca mezcladas dentro del resumen o los pasos.

Responde EXCLUSIVAMENTE con un JSON (sin texto antes ni despues, sin \`\`\`), con esta forma exacta:
{"encontrado":true|false,"resumen":"...","pasos":["...","..."],"fuentes":[{"nombre":"...","url":"...","fecha":"..."}]}

"resumen": 2-4 frases simples que respondan la pregunta central (¿se puede o no, en términos generales?).
"pasos": lista de 2-6 pasos concretos, cada uno una frase corta y accionable (ej. "Solicitar el permiso IFC al SAG antes de construir").
"fuentes": cada fuente real y verificable que hayas usado, con su nombre corto, URL exacta, y fecha de publicación si la tiene.
Si encontrado es false, deja "resumen","pasos" y "fuentes" vacíos.`;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 2500,
        messages: [{ role: 'user', content: prompt }],
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }]
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error('Anthropic API error (consultar-normativa-solar):', response.status, errText);
      return res.status(502).json({ ok: false, mensaje: 'Error de la API de Claude al consultar.', detail: errText.substring(0, 500) });
    }

    const data = await response.json();
    const texto = (data.content || []).filter(b => b.type === 'text').map(b => b.text || '').join('\n').trim();
    const fuentesConsultadas = (data.content || [])
      .filter(b => b.type === 'web_search_tool_result')
      .flatMap(b => (Array.isArray(b.content) ? b.content : []))
      .map(r => r && r.url).filter(Boolean);

    const resultado = extraerJSON(texto);
    if (!resultado) return res.json({ ok: false, mensaje: 'La consulta no devolvió una respuesta interpretable (o se cortó por longitud). Reintenta; si persiste, la consulta es muy compleja para el límite de tokens.', fuentesConsultadas });

    if (!resultado.encontrado) {
      return res.json({ ok: true, encontrado: false,
        mensaje: 'No se encontró normativa específica y verificable para esta comuna. Consulta directamente con la SEC, la CNE o un abogado especializado en energía antes de avanzar con un proyecto solar.',
        fuentesConsultadas });
    }
    // Solo se aceptan fuentes de dominios gubernamentales oficiales; el resto se descarta
    const fuentesCrudas = Array.isArray(resultado.fuentes) ? resultado.fuentes : [];
    const fuentes = fuentesCrudas
      .filter(f => f && /\.gob\.cl(\/|$)|coordinador\.cl(\/|$)/i.test(String(f.url || '').trim().replace(/^https?:\/\//, '')))
      .map(f => ({ nombre: String(f.nombre || '').trim(), url: String(f.url || '').trim(), fecha: String(f.fecha || '').trim() }));
    const pasos = Array.isArray(resultado.pasos) ? resultado.pasos.map(p => String(p || '').trim()).filter(Boolean) : [];

    if (!fuentes.length) {
      return res.json({ ok: true, encontrado: false, mensaje: 'La búsqueda no encontró una fuente gubernamental oficial verificable.', fuentesConsultadas });
    }
    res.json({ ok: true, encontrado: true, resumen: String(resultado.resumen || '').trim(), pasos, fuentes, fuentesConsultadas });
  } catch (err) {
    console.error('Error en /consultar-normativa-solar:', err);
    res.status(500).json({ ok: false, mensaje: 'Error del servidor: ' + err.message });
  }
});
// ──────────────── BUSQUEDA DE COMPARABLES DE MERCADO (IA + busqueda web) ────────────────
// Busca ofertas VIGENTES de campos agricolas en portales reales (Portal Inmobiliario,
// Colliers, GPS Property y otros corredores agricolas chilenos) cerca de la comuna del
// predio. Es una busqueda a pedido, nunca automatica: entrega una LISTA de candidatos para
// que el tasador elija cuales incorporar, cada uno con su fuente y fecha de consulta,
// porque las publicaciones inmobiliarias cambian o se retiran constantemente.
app.post('/buscar-comparables', async (req, res) => {
  try {
    const { comuna, region, superficieObjetivo } = req.body || {};
    if (!comuna) return res.status(400).json({ ok: false, mensaje: 'Falta la comuna del predio.' });
    if (!ANTHROPIC_API_KEY) return res.status(500).json({ ok: false, mensaje: 'Falta ANTHROPIC_API_KEY en el servidor.' });

    const sup = parseFloat(String(superficieObjetivo || '0').replace(',', '.')) || 0;
    const rangoTxt = sup > 0 ? ('Busca preferentemente predios de tamaño similar, entre ' + Math.round(sup * 0.3) + ' y ' + Math.round(sup * 3) + ' hectáreas aproximadamente (el predio en tasación tiene ' + sup + ' ha).') : '';

    const prompt = `Necesito encontrar OFERTAS VIGENTES (publicadas ahora mismo) de campos o predios agrícolas EN VENTA, para usar como referencias de mercado en una tasación agrícola profesional en Chile.

Comuna del predio en tasación: ${comuna}
Región: ${region || '(no especificada)'}
${rangoTxt}

Busca en estos portales y corredores (y otros similares de propiedades agrícolas en Chile si los encuentras):
- portalinmobiliario.com (sección Campos/Terrenos agrícolas)
- colliers.cl o colliers.com (Chile, agrícola)
- gpsproperty.cl (sección Agrícola)
- Otros corredores especializados en campos agrícolas chilenos (ej. Tattersall Campos, Ipropiedadesagricolas, Aqueveque Propiedades, etc.)

Busca ofertas EN LA MISMA COMUNA o en comunas VECINAS de la misma región (prioriza cercanía geográfica real). Busca hasta 6 ofertas distintas si existen.

Para cada oferta que encuentres, extrae SOLO lo que está publicado explícitamente:
- Nombre/referencia de la oferta o corredor
- Ubicación (comuna/sector)
- Superficie en hectáreas
- Precio total (o precio por hectárea si es lo único publicado)
- URL directa de la publicación

Reglas estrictas:
- NUNCA inventes ni estimes un precio o superficie que no esté publicado explícitamente. Si el precio dice "Consultar" o no está publicado, indícalo así, no lo omitas ni lo inventes.
- No repitas la misma propiedad dos veces.
- Cada oferta debe tener su URL real y verificable.
- Si no encuentras ninguna oferta real y vigente, dilo claramente: no inventes ofertas de relleno.

Responde EXCLUSIVAMENTE con un JSON (sin texto antes ni despues, sin \`\`\`), con esta forma exacta:
{"encontrado":true|false,"ofertas":[{"oferta":"...","ubicacion":"...","superficieHa":"...","precioTotal":"...","precioHa":"...","url":"...","fuente":"..."}]}

Si encontrado es false, deja "ofertas" como un array vacío.`;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 2200,
        messages: [{ role: 'user', content: prompt }],
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 10 }]
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error('Anthropic API error (buscar-comparables):', response.status, errText);
      return res.status(502).json({ ok: false, mensaje: 'Error de la API de Claude al buscar.', detail: errText.substring(0, 500) });
    }

    const data = await response.json();
    const texto = (data.content || []).filter(b => b.type === 'text').map(b => b.text || '').join('\n').trim();
    const fuentesConsultadas = (data.content || [])
      .filter(b => b.type === 'web_search_tool_result')
      .flatMap(b => (Array.isArray(b.content) ? b.content : []))
      .map(r => r && r.url).filter(Boolean);

    const resultado = extraerJSON(texto);
    if (!resultado) {
      return res.json({ ok: false, mensaje: 'La búsqueda no devolvió una respuesta interpretable (o se cortó por longitud).', fuentesConsultadas });
    }

    const ofertasCrudas = Array.isArray(resultado.ofertas) ? resultado.ofertas : [];
    // Solo se aceptan ofertas con URL real (segunda capa de seguridad: sin URL, no se puede verificar -> se descarta)
    const ofertas = ofertasCrudas
      .filter(o => o && String(o.url || '').trim().startsWith('http'))
      .slice(0, 6)
      .map(o => ({
        oferta: String(o.oferta || '').trim(),
        ubicacion: String(o.ubicacion || '').trim(),
        superficieHa: String(o.superficieHa || '').trim(),
        precioTotal: String(o.precioTotal || '').trim(),
        precioHa: String(o.precioHa || '').trim(),
        url: String(o.url || '').trim(),
        fuente: String(o.fuente || '').trim()
      }));

    if (!resultado.encontrado || !ofertas.length) {
      return res.json({ ok: true, encontrado: false,
        mensaje: 'No se encontraron ofertas vigentes verificables para ' + comuna + '. Prueba ampliando a una comuna vecina, o agrega referencias manualmente.',
        fuentesConsultadas });
    }

    return res.json({ ok: true, encontrado: true, ofertas, fechaConsulta: new Date().toISOString().substring(0, 10), fuentesConsultadas });
  } catch (err) {
    console.error('Error en /buscar-comparables:', err);
    res.status(500).json({ ok: false, mensaje: 'Error del servidor: ' + err.message });
  }
});

// Cache en memoria de la lista de comunas de SimpleAPI (evita gastar consultas)
const cacheComunas = { lista: null };
const cacheBusquedas = {}; // resultados de buscar-rol por rol+comuna (24 h) para ahorrar cuota SimpleAPI

// SimpleAPI Mapas acepta 1 consulta por segundo y 5 por minuto (documentacion.simpleapi.cl).
// Todas las busquedas pasan por esta fila, que espera su turno en vez de chocar con el limite (error 429).
const MENSAJE_429 = 'SimpleAPI (el servicio que consulta el SII) esta limitando las consultas en este momento (acepta 5 por minuto). Espera 1 o 2 minutos y aprieta el boton una sola vez. Mientras, puedes completar el avaluo y la superficie con el certificado de avaluo del SII.';
const ultimo429 = (debug) => debug.length > 0 && debug[debug.length - 1].status === 429;
// SimpleAPI responde, pero no logra conectarse con el SII (o no contesta): la falla es de ese servicio
const sinConexionSII = (debug) => { const d = debug[debug.length - 1]; return !!d && d.status !== 200 && (!!d.error || /ssl connection|inner exception|timed? ?out|connection (refused|reset|was)/i.test(d.snippet || '')); };
const turnosSimple = []; // hora de las ultimas consultas
let filaSimple = Promise.resolve();
function turnoSimpleAPI() {
  const t = filaSimple.then(async () => {
    for (;;) {
      const ahora = Date.now();
      while (turnosSimple.length && ahora - turnosSimple[0] > 61000) turnosSimple.shift();
      const porMinuto = turnosSimple.length >= 5 ? turnosSimple[0] + 61000 - ahora : 0;
      const porSegundo = turnosSimple.length ? turnosSimple[turnosSimple.length - 1] + 1200 - ahora : 0;
      const espera = Math.max(porMinuto, porSegundo);
      if (espera <= 0) break;
      await esperar(espera);
    }
    turnosSimple.push(Date.now());
  });
  filaSimple = t.catch(() => {});
  return t;
}
async function consultarSimpleAPI(url, opts, debug, label) {
  for (let i = 0; ; i++) {
    await turnoSimpleAPI();
    const r = await intentar(url, opts, debug, label + (i ? ' (tras esperar)' : ''));
    const d = debug[debug.length - 1] || {};
    if (d.status !== 200) console.warn('[SimpleAPI]', label, '->', d.status || d.error, String(d.snippet || '').substring(0, 400));
    // La otra plataforma usa la misma clave, asi que el limite puede llegar igual: se espera una vez y se reintenta
    if (d.status === 429 && i === 0) { await esperar(30000); continue; }
    return r;
  }
}

app.post('/buscar-rol', async (req, res) => {
  const { rol, comuna, region } = req.body || {};
  if (!rol || !comuna) return res.status(400).json({ ok: false, error: 'Faltan rol y comuna' });
  const debug = [];
  // Si SimpleAPI falla, se entrega al menos la ubicacion y la superficie medida del poligono de CIREN
  const fallar = async (r) => res.json({ ...r, ok: false, respaldo: await respaldoCIREN(rol, comuna, region, debug), debug });
  if (!SIMPLEAPI_KEY) return fallar({ error: 'Falta configurar SIMPLEAPI_KEY en Railway (Variables)' });

  const headers = { 'Authorization': SIMPLEAPI_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' };
  const rolLimpio = String(rol).trim();
  const comunaLimpia = String(comuna).trim();

  // Cache: si este rol+comuna ya se consulto con exito en las ultimas 24 h, no gastar cuota
  const claveCache = (rolLimpio + '|' + comunaLimpia).toLowerCase();
  const enCache = cacheBusquedas[claveCache];
  if (enCache && (Date.now() - enCache.t) < 24 * 3600 * 1000) {
    return res.json({ ...enCache.respuesta, cache: true });
  }

  const BASE = 'https://servicios.simpleapi.cl/api/mapas';
  const URL = SIMPLEAPI_URL || (BASE + '/buscar/rol');

  const partes = rolLimpio.split('-').map(s => s.trim());
  const manzana = partes[0] || '';
  const predio = partes[1] || '';

  const norm = s => (s || '').toString().trim().toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  // Detecta el error transitorio del scraper de SimpleAPI contra el SII
  const esErrorComunas = (r) => {
    if (!r) return false;
    const msg = JSON.stringify(r).toLowerCase();
    return r.__status >= 400 && msg.includes('error al obtener comunas');
  };

  let resultado = null;
  let listaComunas = cacheComunas.lista;

  // ── Paso 1: intento directo con reintentos ──
  // "Error al obtener comunas" = fallo transitorio del lado de SimpleAPI/SII.
  // Reintentamos hasta 3 veces con pausa (respetando el limite de 5 consultas/min).
  const bodyDirecto = JSON.stringify({ comuna: comunaLimpia, manzana, predio });
  for (let intento = 1; intento <= 2 && !resultado; intento++) {
    const r = await consultarSimpleAPI(URL, { method: 'POST', headers, body: bodyDirecto }, debug, 'POST directo (intento ' + intento + ')');
    if (r && r.__status === 200) { resultado = r; break; }
    if (ultimo429(debug)) return fallar({ mensaje: MENSAJE_429 });
    if (r && Array.isArray(r.data) && r.data.some(x => x.Comuna || x.comuna)) {
      listaComunas = r.data; cacheComunas.lista = listaComunas;
      break; // nos devolvio alternativas de comuna: pasamos a resolverla
    }
    if (r && (r.__status === 503 || /under construction/i.test(JSON.stringify(r)))) {
      return fallar({ mensaje: '🔧 El servicio de SimpleAPI esta caido en este momento (su servidor muestra "Site Under Construction"). No es un problema de tu plataforma ni de tu cuota. Reintenta en un rato, o usa los botones manuales Avaluo SII / Mapa SII.' });
    }
    if (esErrorComunas(r)) { await sleep(4000); continue; } // transitorio: esperar y reintentar
    if (sinConexionSII(debug)) { if (intento < 2) await sleep(4000); continue; } // SimpleAPI no alcanza al SII: un reintento
    if (r && r.__status === 401) {
      const cuerpo = JSON.stringify(r).toLowerCase();
      const esCuota = cuerpo.includes('l\u00edmite') || cuerpo.includes('limite');
      return fallar({ mensaje: esCuota
        ? 'SimpleAPI: limite de consultas alcanzado en tu plan (modulo Mapas). Espera unos minutos y reintenta; si persiste, revisa el saldo/plan de tu cuenta en simpleapi.cl. Mientras, usa los botones manuales Avaluo SII / Mapa SII.'
        : 'SimpleAPI rechazo la API key (401). Revisa SIMPLEAPI_KEY en Railway.' });
    }
    break; // otro tipo de error: no insistir por la misma via
  }

  // ── Paso 3: resolver la comuna con el catalogo y buscar con el nombre/Id exacto ──
  if (!resultado && Array.isArray(listaComunas)) {
    const objetivo = norm(comunaLimpia);
    let found = listaComunas.find(x => norm(x.Comuna || x.comuna || x.Nombre || x.nombre) === objetivo)
             || listaComunas.find(x => norm(x.Comuna || x.comuna || x.Nombre || x.nombre).includes(objetivo));
    let corregidoDe = null;
    // Si no hubo match exacto ni por substring, probar correccion de tipeo (ej. "OVLLE" -> "OVALLE")
    if (!found && objetivo.length >= 4) {
      let mejor = null, mejorDist = Infinity;
      for (const x of listaComunas) {
        const nombreX = norm(x.Comuna || x.comuna || x.Nombre || x.nombre);
        const d = distanciaLevenshtein(objetivo, nombreX);
        if (d < mejorDist) { mejorDist = d; mejor = x; }
      }
      // Tolerancia: maximo 2 ediciones, y no mas del 25% de la longitud del nombre (evita "corregir" a algo no relacionado)
      if (mejor && mejorDist <= 2 && mejorDist / objetivo.length <= 0.25) {
        found = mejor; corregidoDe = objetivo;
      }
    }
    const comunaId = found && (found.Id || found.id || found.ID || found.Codigo || found.codigo);
    const comunaNombre = found && (found.Comuna || found.comuna || found.Nombre || found.nombre);
    debug.push({ label: 'comuna-resuelta', comunaId: comunaId || 'NO ENCONTRADA', comunaNombre: comunaNombre || '-', buscado: objetivo, totalComunas: listaComunas.length,
      correccionAutomatica: corregidoDe ? ('"' + corregidoDe + '" no existe; se uso la comuna mas parecida: "' + comunaNombre + '"') : null });

    const bodies = [];
    if (comunaNombre) bodies.push({ comuna: comunaNombre, manzana, predio });
    if (comunaId !== undefined && comunaId !== null) bodies.push({ comuna: comunaId, manzana, predio });
    for (const b of bodies) {
      await sleep(2000);
      const r = await consultarSimpleAPI(URL, { method: 'POST', headers, body: JSON.stringify(b) }, debug, 'POST ' + JSON.stringify(b));
      if (r && r.__status === 200) { resultado = r; if (corregidoDe) resultado.__comunaCorregida = comunaNombre; break; }
      if (ultimo429(debug)) return fallar({ mensaje: MENSAJE_429 });
    }
  }

  if (!resultado) {
    const huboTransitorio = debug.some(d => (d.snippet || '').toLowerCase().includes('error al obtener comunas'));
    const mensaje = huboTransitorio
      ? 'SimpleAPI no logro consultar el SII en este momento (fallo temporal de su lado). Espera 1-2 minutos y vuelve a intentar. Si persiste, usa los botones manuales.'
      : sinConexionSII(debug)
        ? 'SimpleAPI no logra conectarse con el SII en este momento. La falla es de ese servicio, no de tu plataforma ni de tu cupo.'
        : 'Ninguna ruta respondio con datos. Revisa el detalle.';
    return fallar({ mensaje });
  }

  // Mapeo flexible de campos (nombres reales confirmados de SimpleAPI Mapas)
  const cand = (resultado && (resultado.Datos || resultado.datos)) || (Array.isArray(resultado) ? resultado[0] : (resultado.data || resultado.predio || resultado.resultado || resultado));
  const g = (o, ...keys) => { for (const k of keys) { if (o && o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; } return ''; };

  const datosMap = {
    avaluoFiscal: String(g(cand, 'ValorTotal', 'avaluo', 'avaluoTotal', 'avaluoFiscal')),
    avaluoAfecto: String(g(cand, 'ValorAfecto')),
    avaluoExento: String(g(cand, 'ValorExento')),
    superficie: String(g(cand, 'SuperficieTerreno', 'superficie', 'superficieTerreno')),
    unidad: String(g(cand, 'UnidadMedida')),
    destino: String(g(cand, 'Destino', 'destino', 'uso')),
    direccion: String(g(cand, 'Direccion', 'direccion')),
    periodo: String(g(cand, 'Periodo', 'periodo')),
    areaHomogenea: String(g(cand, 'AreaHomogenea', 'areaHomogenea', 'AH')).trim(),
    reavaluo: String(g(cand, 'Reavalúo', 'Reavaluo', 'reavaluo')),
    ubicacionTipo: String(g(cand, 'Ubicación', 'Ubicacion', 'ubicacion')),
    lat: String(g(cand, 'PosicionX', 'lat', 'latitud')),
    lon: String(g(cand, 'PosicionY', 'lng', 'lon', 'longitud'))
  };

  console.log('SimpleAPI respuesta completa:', JSON.stringify(cand).substring(0, 2000));

  const vacio = !datosMap.avaluoFiscal && !datosMap.superficie && !datosMap.destino && !datosMap.lat;
  if (vacio) {
    debug.push({ label: 'RESPUESTA-COMPLETA (enviar a Claude para mapear campos)', respuesta: cand });
    return res.json({ ok: false, mensaje: 'El rol se encontro, pero los nombres de campos son distintos. Envia el detalle a Claude.', debug });
  }

  // ── Inscripcion en el Conservador segun el catastro del SII (API Gateway) ──
  const idComunaSII = cand && (cand.IdComuna || cand.idComuna);
  if (APIGATEWAY_TOKEN && idComunaSII && manzana && predio) {
    try {
      const urlAG = 'https://app.apigateway.cl/api/v2/sii/bienes_raices/propiedades/rol/' + encodeURIComponent(idComunaSII) + '/' + encodeURIComponent(manzana) + '/' + encodeURIComponent(predio);
      const rAG = await fetch(urlAG, { headers: { 'Authorization': 'Token ' + APIGATEWAY_TOKEN, 'Accept': 'application/json' }, signal: AbortSignal.timeout(25000) });
      const tAG = await rAG.text();
      console.log('API Gateway rol', idComunaSII, manzana + '-' + predio, '->', rAG.status, tAG.substring(0, 800));
      let jAG = null; try { jAG = JSON.parse(tAG); } catch (e) {}
      // La respuesta puede venir directa, dentro de "data"/"propiedad" o como lista (un rol con varios propietarios)
      const lista = !jAG ? [] : Array.isArray(jAG) ? jAG : Array.isArray(jAG.data) ? jAG.data : Array.isArray(jAG.propiedades) ? jAG.propiedades : [jAG.data || jAG.propiedad || jAG];
      const conIns = lista.filter(x => x && (x.fojas || x.numero || x.anno || x.fechaInscripcion));
      if (rAG.ok && conIns.length) {
        const x = conIns[0];
        datosMap.inscripcion = { fojas: x.fojas || '', numero: x.numero || '', anno: x.anno || '', fechaInscripcion: x.fechaInscripcion || '',
          rutPropietario: x.rutPropietario || '', porcentajeDerecho: x.porcentajeDerecho ?? '', supTerreno: x.supTerreno ?? '',
          otros: conIns.slice(1).map(o => ({ fojas: o.fojas || '', numero: o.numero || '', anno: o.anno || '', rutPropietario: o.rutPropietario || '', porcentajeDerecho: o.porcentajeDerecho ?? '' })),
          fuente: 'Catastro de Bienes Raices del SII (via API Gateway)' };
        debug.push({ label: 'inscripcion-CBR', ok: true });
      } else debug.push({ label: 'inscripcion-CBR', ok: false, status: rAG.status, snippet: tAG.substring(0, 300) });
    } catch (e) { debug.push({ label: 'inscripcion-CBR', ok: false, error: e.message }); }
  }

  const respuestaOk = { ok: true, datos: datosMap, raw: cand, debug };
  cacheBusquedas[claveCache] = { t: Date.now(), respuesta: respuestaOk };
  res.json(respuestaOk);
});


// ──────── SUELOS AUTOMATICOS: CIREN Propiedades Rurales + Estudio Agrologico ────────
const turf = require('@turf/turf');
const XLSX = require('xlsx');
const proj4 = require('proj4');

const CIREN_BASE = 'https://esri.ciren.cl/server/rest/services';
const CAPAS_REGION = [
  { id: 0, kw: ['ARICA'] }, { id: 1, kw: ['TARAPAC'] }, { id: 2, kw: ['ATACAMA'] },
  { id: 3, kw: ['COQUIMBO'] }, { id: 4, kw: ['VALPARA'] }, { id: 5, kw: ['METROPOLITANA'] },
  { id: 14, kw: ['HIGGINS', 'LIBERTADOR'] } /* CIREN reemplazó la capa 6 por la 14 (O'Higgins, CIREN 2026) en dic-2026 */, { id: 7, kw: ['MAULE'] }, { id: 8, kw: ['UBLE'] },
  { id: 9, kw: ['BIOB'] }, { id: 10, kw: ['ARAUCAN'] }, { id: 11, kw: ['RIOS', 'RÍOS'] },
  { id: 12, kw: ['LAGOS'] }, { id: 13, kw: ['AYS'] }
];
const cacheSuelosCapas = { lista: null };
const cacheMetaSuelos = {}; // metadata (alias y dominios) por capa de suelos
// Catalogo de capas de SIT Rural. Se guarda en memoria con vencimiento: un catalogo
// vacio o fallido NUNCA se guarda (antes, un corte momentaneo de SIT Rural dejaba el
// catalogo vacio hasta el siguiente reinicio, y ninguna comuna encontraba capas).
const cacheSitrural = { capas: null, desde: 0 };
const CACHE_SIT_MS = 6 * 60 * 60 * 1000;   // 6 horas
const cacheUso = { svc: null, capas: null };

const normU = s => (s || '').toString().replace(/[\u00a0\u2007\u202f]/g, ' ').trim().replace(/\s+/g, ' ').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

// Una misma comuna se escribe distinto en cada fuente: CIREN usa MARCHIHUE y
// SIT Rural MARCHIGUE; hay decenas de casos asi (H/G, C/K, S/Z, con o sin acento).
// Se compara una forma "fonetica" que unifica esas variantes ortograficas.
const claveFonetica = s => normU(s)
  .replace(/[^A-Z]/g, '')      // fuera espacios, guiones y diereses ya quitadas por normU
  .replace(/[GH]U([EI])/g, 'U$1') // GUE/GUI y HUE/HUI convergen (Marchigue = Marchihue)
  .replace(/QU/g, 'K').replace(/C([EI])/g, 'S$1').replace(/C/g, 'K')
  .replace(/Z/g, 'S').replace(/V/g, 'B').replace(/Y/g, 'I')
  .replace(/LL/g, 'I').replace(/H/g, '')      // MARCHIHUE y MARCHIGUE convergen
  .replace(/(.)\1+/g, '$1');  // letras repetidas

function claseDesdeTexto(v){
  const t = normU(v).trim();
  const m = t.match(/^(VIII|VII|VI|V|IV|III|II|I)/);
  if (m) return m[1];
  const n = t.match(/^([1-8])/);
  if (n) return ['I','II','III','IV','V','VI','VII','VIII'][parseInt(n[1])-1];
  return null;
}

// Rol que no esta en el catastro de propiedades de CIREN (subdivision reciente o rol renumerado): se buscan
// sus plantaciones POR NUMERO DE ROL en el catastro fruticola, y que poligono antiguo ocupa hoy ese lugar.
// Nada se da por bueno: el rol antiguo se informa para que el tasador decida.
async function rolSinCatastro({ formasRol, comuna, capa, lat, lon, debug }) {
  const salida = { plantaciones: null, fruticolaNota: '', rolAnterior: null };
  const enRoles = (campo) => campo + ' IN (' + formasRol.map(r => "'" + r.replace(/'/g, '') + "'").join(',') + ')';
  const com = normU(comuna).replace(/[^A-Z ]/g, '');
  let dibujos = [], detalle = null, fuenteF = '';
  try { // 1) CIREN: cuarteles declarados con este rol
    const U = CIREN_BASE + '/IDEMINAGRI/CATASTRO_FRUTICOLA/MapServer';
    const jl = await (await fetch(U + '?f=json')).json();
    const cF = (jl.layers || []).find(l => /PRODUCTORES FRUTICOLAS/.test(normU(l.name)) && capa.kw.some(k => normU(l.name).includes(normU(k))));
    if (cF) {
      const j = await (await fetch(U + '/' + cF.id + '/query?where=' + encodeURIComponent(enRoles('rolpredi') + " AND UPPER(desccomu) LIKE '%" + com + "%'") + '&outFields=*&returnGeometry=true&outSR=4326&f=geojson')).json();
      dibujos = (j.features || []).filter(f => f && f.geometry);
      fuenteF = cF.name.replace(/\s*\/\/\s*/g, ', ');
    }
    debug.push({ paso:'rol-nuevo-frutales-ciren', cuarteles: dibujos.length });
  } catch (e) { debug.push({ paso:'rol-nuevo-frutales-ciren', error: e.message }); }
  try { // 2) SIT Rural: los mismos cuarteles con variedad, año y arboles (no todas las comunas publican el rol)
    const W = 'https://visor.sitrural.cl/geoserver/ows';
    if (!cacheSitrural.capas || !cacheSitrural.capas.length) {
      const xml = await (await fetch(W + '?service=WFS&version=1.0.0&request=GetCapabilities')).text();
      const capas = [...xml.matchAll(/<FeatureType[^>]*>([\s\S]*?)<\/FeatureType>/g)].map(m => ({ n: (m[1].match(/<Name>([^<]+)</) || [])[1] || '', t: (m[1].match(/<Title>([^<]*)</) || [])[1] || '' })).filter(x => x.n);
      if (capas.length) { cacheSitrural.capas = capas; cacheSitrural.desde = Date.now(); }
    }
    const junto = (x) => normU(x).replace(/[^A-Z0-9]/g, '');
    const cS = (cacheSitrural.capas || []).find(x => /FRUT/i.test(x.t + ' ' + x.n) && junto(x.t + x.n).includes(junto(com)));
    if (cS) {
      const tx = await (await fetch(W + '?service=WFS&version=1.0.0&request=GetFeature&outputFormat=application/json&srsName=EPSG:4326&maxFeatures=500&typeName=' + encodeURIComponent(cS.n) + '&CQL_FILTER=' + encodeURIComponent(enRoles('rolpredi')))).text();
      const j = tx.trim()[0] === '{' ? JSON.parse(tx) : null;
      detalle = j && Array.isArray(j.features) && j.features.length ? j.features.filter(f => f && f.geometry) : null;
      debug.push({ paso:'rol-nuevo-frutales-sitrural', capa: cS.t, cuarteles: detalle ? detalle.length : 0, publicaRol: !!j });
      if (detalle) fuenteF = 'SIT Rural, ' + cS.t;
    }
  } catch (e) { debug.push({ paso:'rol-nuevo-frutales-sitrural', error: e.message }); }

  const usar = detalle || dibujos;
  if (usar.length) {
    const val = (f, rx) => { const q = f.properties || {}; const k = Object.keys(q).filter(x => rx.test(x) && q[x] != null && String(q[x]).trim() !== '').sort()[0]; return k ? String(q[k]).trim() : ''; };
    const sup = (f) => parseFloat(val(f, /^SUP/i).replace(',', '.')) || 0;
    const mezcla = {};
    usar.forEach(f => { const k = JSON.stringify(f.geometry.coordinates); (mezcla[k] = mezcla[k] || []).push(f); });
    const grupos = {};
    Object.values(mezcla).forEach(fs => {
      const ha = turf.area(fs[0]) / 10000, tot = fs.reduce((a, f) => a + sup(f), 0);
      fs.forEach(f => {
        const especie = detalle ? val(f, /ESPE/i) : [...new Set(Object.keys(f.properties || {}).filter(k => /^especie/i.test(k)).sort().map(k => String(f.properties[k] || '').trim()).filter(Boolean))].join(' / ');
        if (!especie) return;
        const variedad = detalle ? val(f, /VARI/i) : '', anio = detalle ? val(f, /ANO|AGNO|PLANT/i).replace(/[^0-9]/g, '').substring(0, 4) : '';
        const g = grupos[especie + '|' + variedad + '|' + anio] = grupos[especie + '|' + variedad + '|' + anio] || { especie, variedad, anio, arboles: 0, has: 0 };
        g.has += ha * (fs.length < 2 ? 1 : fs.every(x => sup(x) > 0) ? sup(f) / tot : 1 / fs.length);
        g.arboles += detalle ? (parseFloat(val(f, /ARBO/i)) || 0) : 0;
      });
    });
    const lista = Object.values(grupos).sort((a, b) => b.has - a.has).map(g => ({ ...g, has: Math.round(g.has * 100) / 100, arboles: Math.round(g.arboles) }));
    if (lista.length) {
      salida.plantaciones = lista;
      salida.fruticolaNota = 'Plantaciones declaradas con este mismo rol (' + fuenteF + ')' + (detalle ? '.' : ': trae especie y superficie; completa variedad, año y arboles.');
    }
  }
  try { // 3) Poligono antiguo en ese lugar: primero las coordenadas del SII, si no el centro de un cuartel
    const la = parseFloat(lat), lo = parseFloat(lon);
    const delSII = Number.isFinite(la) && Number.isFinite(lo) && la < -17 && la > -56 && lo < -66 && lo > -76;
    const punto = delSII ? [lo, la] : usar.length ? turf.pointOnFeature(usar[0]).geometry.coordinates : null;
    if (punto) {
      const j = await (await fetch(CIREN_BASE + '/IDEMINAGRI/PROPIEDADES_RURALES/MapServer/' + capa.id + '/query?geometry=' + punto.join(',') + '&geometryType=esriGeometryPoint&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=*&returnGeometry=true&outSR=4326&f=geojson')).json();
      const f = (j.features || []).find(x => x && x.geometry && /^\d+-\d+$/.test(String((x.properties || {}).rol || '').trim()) && claveFonetica((x.properties || {}).desccomu) === claveFonetica(comuna));
      if (f) salida.rolAnterior = { rol: String(f.properties.rol).trim(), superficieHa: (turf.area(f) / 10000).toFixed(2), segun: delSII ? 'las coordenadas del SII' : 'la ubicacion de sus plantaciones' };
      debug.push({ paso:'rol-nuevo-poligono', segun: delSII ? 'SII' : 'frutales', punto, encontrado: salida.rolAnterior });
    }
  } catch (e) { debug.push({ paso:'rol-nuevo-poligono', error: e.message }); }
  return salida;
}

// Respaldo de /buscar-rol: poligono(s) del rol en el catastro de CIREN. Exige que la comuna calce,
// porque los numeros de rol se repiten entre comunas. No trae avaluo ni superficie del SII.
async function respaldoCIREN(rol, comuna, region, debug) {
  try {
    const regionU = normU(region || '');
    const capa = regionU && CAPAS_REGION.find(cr => cr.kw.some(k => regionU.includes(k)));
    const m = String(rol).trim().match(/^0*(\d+)\s*[-–/ ]\s*0*(\d+)$/);
    if (!capa || !m) return null;
    const formas = [m[1] + '-' + m[2], m[1].padStart(5, '0') + '-' + m[2].padStart(5, '0')];
    const url = CIREN_BASE + '/IDEMINAGRI/PROPIEDADES_RURALES/MapServer/' + capa.id + '/query?where=' +
      encodeURIComponent('rol IN (' + formas.map(r => "'" + r + "'").join(',') + ')') + '&outFields=rol,desccomu&returnGeometry=true&outSR=4326&f=geojson';
    const j = await (await fetch(url, { signal: AbortSignal.timeout(15000) })).json();
    const fB = claveFonetica(comuna);
    const propios = (j.features || []).filter(f => {
      const c = (f.properties || {}).desccomu;
      return f.geometry && (normU(c) === normU(comuna) || (fB.length >= 5 && claveFonetica(c) === fB));
    });
    debug.push({ label: 'respaldo-CIREN', encontrados: propios.length });
    if (!propios.length) return null;
    const areas = propios.map(f => turf.area(f) / 10000);
    const mayor = propios[areas.indexOf(Math.max(...areas))];
    const [lon, lat] = turf.pointOnFeature(mayor).geometry.coordinates;
    return { lat: lat.toFixed(6), lon: lon.toFixed(6), superficieHa: Math.round(areas.reduce((a, b) => a + b, 0) * 100) / 100, poligonos: propios.length };
  } catch (e) { debug.push({ label: 'respaldo-CIREN', error: e.message }); return null; }
}

const manejadorSuelos = async (req, res) => {
  const { rol, comuna, region, soloGeo } = Object.keys(req.body || {}).length ? req.body : (req.query || {});
  if (!rol || !comuna) return res.status(400).json({ ok:false, error:'Faltan rol y comuna' });

  const debug = [];
  try {
    // 1) Capa regional de propiedades rurales
    const regionU = normU(region || '');
    const capa = CAPAS_REGION.find(cr => cr.kw.some(k => regionU.includes(k)));
    if (!capa) return res.json({ ok:false, mensaje:'No pude identificar la region "' + region + '". Completa la region en el formulario.', debug });

    // 2) Poligono del predio por rol + comuna
    const rolLimpio = String(rol).trim();
    // El rol se escribe con o sin ceros a la izquierda (00158-00419 = 158-419): se buscan ambas formas
    const mRol = rolLimpio.match(/^0*(\d+)\s*[-–/ ]\s*0*(\d+)$/);
    const formasRol = [...new Set([rolLimpio, mRol ? mRol[1] + '-' + mRol[2] : '', mRol ? mRol[1].padStart(5, '0') + '-' + mRol[2].padStart(5, '0') : ''].filter(Boolean))];
    const rolWhere = 'rol IN (' + formasRol.map(r => "'" + r.replace(/'/g, '') + "'").join(',') + ')';
    const where = encodeURIComponent(rolWhere + " AND UPPER(desccomu) LIKE '%" + normU(comuna) + "%'");
    const urlPredio = CIREN_BASE + '/IDEMINAGRI/PROPIEDADES_RURALES/MapServer/' + capa.id +
      '/query?where=' + where + '&outFields=*&returnGeometry=true&outSR=4326&f=geojson';
    const rp = await fetch(urlPredio);
    const txtPredio = await rp.text();
    let gj;
    try { gj = JSON.parse(txtPredio); }
    catch (e) {
      debug.push({ paso:'predio', url: urlPredio, status: rp.status, error: 'CIREN no respondio con datos (' + txtPredio.slice(0, 80).replace(/\s+/g, ' ') + ')' });
      return res.json({ ok:false, mensaje:'CIREN no entrego el poligono del predio (capa ' + capa.id + ', respuesta ' + rp.status + '). Puede ser una caida momentanea de CIREN: intenta de nuevo en unos minutos.', debug });
    }
    debug.push({ paso:'predio', url: urlPredio, status: rp.status, features: (gj.features||[]).length });

    if (!gj.features || !gj.features.length) {
      // Antes de soltar el filtro de comuna, se prueban las variantes ortograficas
      // habituales entre fuentes: Marchigue/Marchihue, Coigueco/Coihueco, etc.
      const base = normU(comuna);
      const variantes = [...new Set([
        base.replace(/GU([EI])/g, 'HU$1'),   // MARCHIGUE -> MARCHIHUE
        base.replace(/HU([EI])/g, 'GU$1'),   // MARCHIHUE -> MARCHIGUE
        base.replace(/G/g, 'H'), base.replace(/H/g, 'G'),
      ])].filter(v => v && v !== base);
      for (const v of variantes) {
        const urlV = CIREN_BASE + '/IDEMINAGRI/PROPIEDADES_RURALES/MapServer/' + capa.id +
          '/query?where=' + encodeURIComponent(rolWhere + " AND UPPER(desccomu) LIKE '%" + v + "%'") +
          '&outFields=*&returnGeometry=true&outSR=4326&f=geojson';
        const rv = await fetch(urlV);
        const gv = await rv.json();
        debug.push({ paso:'predio-variante', variante: v, status: rv.status, features: (gv.features||[]).length });
        if (gv.features && gv.features.length) {
          gj.features = gv.features;
          debug.push({ paso:'predio-variante-ok', nota: 'La comuna figura en CIREN como "' + v + '". Se uso esa forma.' });
          break;
        }
      }
    }

    if (!gj.features || !gj.features.length) {
      // reintento sin filtro de comuna
      const url2 = CIREN_BASE + '/IDEMINAGRI/PROPIEDADES_RURALES/MapServer/' + capa.id +
        "/query?where=" + encodeURIComponent(rolWhere) + '&outFields=*&returnGeometry=true&outSR=4326&f=geojson';
      const rp2 = await fetch(url2);
      const gj2 = await rp2.json();
      debug.push({ paso:'predio-sin-comuna', status: rp2.status, features: (gj2.features||[]).length });
      if (gj2.features && gj2.features.length) {
        // Seguridad: verificar que el rol encontrado sea realmente de la comuna solicitada.
        // Los numeros de rol se repiten entre comunas: analizar otro campo en silencio es inaceptable.
        const comEncontrada = String((gj2.features[0].properties || {}).desccomu || '').trim();
        // Se acepta la misma comuna escrita distinto entre fuentes (Marchigue / Marchihue)
        const fA = claveFonetica(comEncontrada), fB = claveFonetica(comuna);
        const calza = normU(comEncontrada).includes(normU(comuna)) || normU(comuna).includes(normU(comEncontrada)) ||
                      (fA.length >= 5 && fB.length >= 5 && (fA.includes(fB) || fB.includes(fA)));
        if (!calza) {
          return res.json({ ok:false,
            mensaje:'⚠ El rol ' + rolLimpio + ' NO aparece en el catastro RURAL de ' + comuna + ' (existe un rol ' + rolLimpio + ' rural, pero en la comuna de ' + comEncontrada + '). Posibles causas: (1) el rol es URBANO — verifica en SII Mapas si dice Ubicacion: Urbana, en cuyo caso no corresponde a esta plataforma de predios agricolas; (2) el numero de rol o la comuna estan mal escritos.',
            comunaEncontrada: comEncontrada, debug });
        }
        gj.features = gj2.features;
      }
      // No figurar en el catastro CIREN NO prueba que el rol sea urbano o no agricola:
      // ese catastro no esta al dia para todos los roles (p.ej. subdivisiones recientes).
      // Solo se informa el hecho verificable; el destino lo determina el SII.
      // (noAgricola se mantiene solo por compatibilidad con versiones anteriores del frontend.)
      else {
        const extra = soloGeo ? {} : await rolSinCatastro({ formasRol, comuna, capa, lat: (req.body || {}).lat || (req.query || {}).lat, lon: (req.body || {}).lon || (req.query || {}).lon, debug });
        return res.json({ ok:true, sinCatastroRural:true, noAgricola:true, rolAnterior: extra.rolAnterior || null,
        mensaje:'El rol ' + rolLimpio + ' no figura en el catastro de propiedades rurales de CIREN (IDE Minagri), que es la misma base que usa SIT Rural. Esto no significa que el rol sea urbano ni que no sea agricola: el destino lo define el SII. Las clases y usos de suelo de este rol no se pueden calcular automaticamente; completalos a mano.',
        superficieHa:'0', superficieSII:null, clases:{}, serie:'', usos:{}, plantaciones: extra.plantaciones || null, fruticolaNota: extra.fruticolaNota || '', capaFruticola:null,
        caracteristicas:{}, camposDominante:null, capacidadUso:'', notaClases:'', bbox:null, capaSueloId:null, capaPredioId:null, clasesSIIfiscal:null,
        fuente:'CIREN - IDE Minagri (referencial)', debug });
      }
    }

    // Superficie SII registrada en el catastro (campo tipo "superfirea" del rol)
    const propsRol = gj.features[0].properties || {};
    const kSup = Object.keys(propsRol).find(k => /SUPERF/i.test(k) && propsRol[k] !== null && String(propsRol[k]).trim() !== '');
    const superficieSII = kSup ? (parseFloat(String(propsRol[kSup]).replace(',', '.')) || null) : null;
    debug.push({ paso:'superficie-sii', campo: kSup || 'no encontrado', valor: superficieSII });

    // Clasificacion de suelos SII (fiscal): campos rieNrea_ha / secNrea_ha del propio registro
    // del catastro de propiedades rurales (la misma tabla que muestra el visor de SIT Rural).
    // Es la clasificacion que el SII usa para el avaluo — NO es la capacidad de uso CIREN.
    const ROMSII = ['I','II','III','IV','V','VI','VII','VIII'];
    const clasesSIIriego = {}, clasesSIIsecano = {};
    let totalClasesSII = 0;
    for (let ci = 1; ci <= 8; ci++) {
      if (ci <= 4) {
        const kR = Object.keys(propsRol).find(k => new RegExp('^rie' + ci + 'rea', 'i').test(k));
        const vR = kR ? (parseFloat(String(propsRol[kR]).replace(',', '.')) || 0) : 0;
        if (vR > 0) { clasesSIIriego[ROMSII[ci-1]] = Math.round(vR*100)/100; totalClasesSII += vR; }
      }
      const kS = Object.keys(propsRol).find(k => new RegExp('^sec' + ci + 'rea', 'i').test(k));
      const vS = kS ? (parseFloat(String(propsRol[kS]).replace(',', '.')) || 0) : 0;
      if (vS > 0) { clasesSIIsecano[ROMSII[ci-1]] = Math.round(vS*100)/100; totalClasesSII += vS; }
    }
    let clasesSIIfiscal = totalClasesSII > 0
      ? { riego: clasesSIIriego, secano: clasesSIIsecano, total: Math.round(totalClasesSII*100)/100 }
      : null;
    debug.push({ paso:'clases-sii-fiscal', encontrado: !!clasesSIIfiscal, detalle: clasesSIIfiscal,
      nota: gj.features.length > 1 ? 'Rol en varias partes: la clasificacion fiscal se toma del primer registro (es del rol completo).' : undefined });

    let predio = gj.features[0];
    if (gj.features.length > 1) {
      // El rol puede venir en varias partes (paños separados): se unen todas para el analisis
      try {
        for (let fi = 1; fi < gj.features.length; fi++) {
          const u = turf.union(turf.featureCollection([predio, gj.features[fi]]));
          if (u) predio = u;
        }
        debug.push({ paso:'predio-multipartes', partes: gj.features.length, nota:'El rol viene en varias partes; se analizan todas unidas.' });
      } catch (e) { debug.push({ paso:'predio-union-error', error: e.message }); }
    }
    const superficieHa = turf.area(predio) / 10000;

    // "Solo KMZ": basta el poligono del rol; se omiten suelos, SIT Rural, frutales, etc. (lentos)
    if (soloGeo) {
      const kNom0 = Object.keys(propsRol).find(k => /^nompred|^nom_pred|^nombre/i.test(k));
      return res.json({ ok:true, soloGeo:true, superficieHa: superficieHa.toFixed(2), superficieSII,
        nombrePredio: kNom0 ? String(propsRol[kNom0] || '').trim() : '',
        predioGeo: predio.geometry, bbox: turf.bbox(predio), fuente:'CIREN - IDE Minagri (referencial)' });
    }

    // 3) Capas del estudio agrologico (cache)
    if (!cacheSuelosCapas.lista) {
      const rs = await fetch(CIREN_BASE + '/ESTUDIO_AGROLOGICO_SUELOS/MapServer?f=json');
      const js = await rs.json();
      cacheSuelosCapas.lista = js.layers || [];
      debug.push({ paso:'capas-suelos', total: cacheSuelosCapas.lista.length, nombres: cacheSuelosCapas.lista.map(l=>l.name).slice(0,20) });
    }
    let capaSuelo = cacheSuelosCapas.lista.find(l => capa.kw.some(k => normU(l.name).includes(k)));
    if (!capaSuelo && cacheSuelosCapas.lista.length === 1) capaSuelo = cacheSuelosCapas.lista[0];
    if (!capaSuelo) debug.push({ paso:'capa-suelo-no-existe', nota:'CIREN no tiene ninguna capa de suelo indexada para esta region; se omite la consulta CIREN y se intentara SIT Rural como respaldo mas abajo.' });

    // 4) Suelos que intersectan el predio (bbox del predio como filtro espacial)
    // Si no hay capa CIREN para la region, gsu queda vacio "a proposito" (sin consultar nada)
    // y el flujo sigue igual hacia SIT Rural mas abajo, en vez de cortarse aqui.
    const bb = turf.bbox(predio);
    let gsu = { features: [] };
    if (capaSuelo) {
      const urlSuelos = CIREN_BASE + '/ESTUDIO_AGROLOGICO_SUELOS/MapServer/' + capaSuelo.id +
        '/query?geometry=' + bb.join(',') + '&geometryType=esriGeometryEnvelope&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=*&returnGeometry=true&outSR=4326&f=geojson';
      const rsu = await fetch(urlSuelos);
      gsu = await rsu.json();
      debug.push({ paso:'suelos', capa: capaSuelo.name, id: capaSuelo.id, status: rsu.status, features: (gsu.features||[]).length,
        camposEjemplo: gsu.features && gsu.features[0] ? Object.keys(gsu.features[0].properties||{}) : [] });
    }

    if (!gsu.features || !gsu.features.length) {
      // ANTES esto cortaba la funcion aqui mismo y nunca se llegaba a intentar SIT Rural.
      // Ahora se deja constancia en el debug y el flujo SIGUE: mas abajo, SIT Rural (6c)
      // y el catastro de uso CONAF (6d/7) igual se intentan como respaldo. Si al final
      // del todo tampoco encontraron nada, recien ahi se informa "sin datos" (ver notaClases).
      debug.push({ paso:'suelos-ciren-vacio', nota:'CIREN no tiene poligonos de suelo para este predio; se intentara SIT Rural como respaldo mas abajo.' });
    }

    // 5) Detectar campo de clase y de serie
    const props0 = (gsu.features[0] && gsu.features[0].properties) || {};
    const claveClase = Object.keys(props0).find(k => /capac|cus|clase|us[oe]?$/i.test(k) && claseDesdeTexto(props0[k])) ||
                       Object.keys(props0).find(k => claseDesdeTexto(props0[k]));
    const claveSerie = Object.keys(props0).find(k => /serie|nomserie|asociaci/i.test(k));
    debug.push({ paso:'campos', claveClase, claveSerie });

    // 6) Interseccion y hectareas por clase + lista de poligonos ordenada por superficie
    const clases = {};
    let serie = '';
    // Rastrea de DONDE vino cada dato realmente, para no decir siempre "CIREN" cuando
    // en realidad SIT Rural fue el que encontro clase/serie/caracteristicas. Se completa
    // mas abajo, justo cuando cada bloque (CIREN o SIT Rural) efectivamente aporta el dato.
    const fuentePorCampo = { clases: null, serie: null, caracteristicas: null };
    const intersecciones = [];
    for (const f of gsu.features) {
      try {
        const inter = turf.intersect(turf.featureCollection([predio, f]));
        if (!inter) continue;
        const ha = turf.area(inter) / 10000;
        if (ha < 0.005) continue;
        intersecciones.push({ f, ha });
        const clase = claveClase ? claseDesdeTexto(f.properties[claveClase]) : null;
        if (clase) { clases[clase] = (clases[clase] || 0) + ha; fuentePorCampo.clases = 'CIREN'; }
        if (!serie && claveSerie && f.properties[claveSerie]) { serie = String(f.properties[claveSerie]); fuentePorCampo.serie = 'CIREN'; }
      } catch(e) { debug.push({ paso:'interseccion-error', error: e.message }); }
    }
    intersecciones.sort((a, b) => b.ha - a.ha);
    const dominante = intersecciones.length ? intersecciones[0].f : null;
    const dominanteHa = intersecciones.length ? intersecciones[0].ha : 0;

    // 6b) Caracteristicas del suelo (v2): busca por NOMBRE y ALIAS de campo,
    // y traduce codigos usando los dominios oficiales de la capa CIREN (sin inventar valores)
    const caracteristicas = {};
    let camposDominante = null;
    try {
      if (!capaSuelo) throw new Error('__sin_capa_ciren__'); // no hay capa CIREN para esta region: se omite (SIT Rural puede llenar esto mas abajo)
      if (!cacheMetaSuelos[capaSuelo.id]) {
        const rm = await fetch(CIREN_BASE + '/ESTUDIO_AGROLOGICO_SUELOS/MapServer/' + capaSuelo.id + '?f=json');
        const jm = await rm.json();
        cacheMetaSuelos[capaSuelo.id] = jm.fields || [];
      }
      const fields = cacheMetaSuelos[capaSuelo.id];
      debug.push({ paso:'meta-capa', totalCampos: fields.length, campos: fields.map(f => f.name + (f.alias && f.alias !== f.name ? ' (' + f.alias + ')' : '')).slice(0, 40) });
      const metaDe = {};
      for (const fm of fields) metaDe[fm.name] = fm;

      // Traduce codigo -> descripcion oficial si el campo tiene dominio de valores en CIREN
      const decodificar = (nombreCampo, valor) => {
        const fm = metaDe[nombreCampo];
        if (fm && fm.domain && Array.isArray(fm.domain.codedValues)) {
          const cv = fm.domain.codedValues.find(cc => String(cc.code) === String(valor));
          if (cv) return String(cv.name);
        }
        return String(valor).trim();
      };

      const esValorUtil = v => v !== null && v !== undefined && String(v).trim() !== '' && String(v).trim() !== '0';

      const OBJETIVOS = [
        ['textura',      /TEXTURA|TEXTTEXT/i],
        ['profundidad',  /PROF/i],
        ['drenaje',      /DREN/i],
        ['pendiente',    /PEND|SLOPE/i],
        ['erosion',      /EROS/i],
        ['pedregosidad', /PEDRE|PIEDR|PDG|ROCOS/i],
        ['ph',           /(^|_)PH($|_)|ACIDEZ/i],
        ['aptitud',      /APTITUD|APT/i]
      ];

      for (const [clave, rx] of OBJETIVOS) {
        // Campos candidatos: coinciden por nombre O por alias descriptivo
        const candidatos = fields.filter(fm => rx.test(fm.name) || rx.test(fm.alias || '')).map(fm => fm.name);
        // Recorre poligonos del predio del mas grande al mas chico y toma el primer valor real
        for (const { f } of intersecciones) {
          const dp = f.properties || {};
          const campo = candidatos.find(k => esValorUtil(dp[k])) ||
                        Object.keys(dp).find(k => rx.test(k) && esValorUtil(dp[k]));
          if (campo) { caracteristicas[clave] = decodificar(campo, dp[campo]); fuentePorCampo.caracteristicas = 'CIREN'; break; }
        }
      }

      if (!serie) {
        const rxS = /SERIE|ASOCIA/i;
        const candS = fields.filter(fm => rxS.test(fm.name) || rxS.test(fm.alias || '')).map(fm => fm.name);
        for (const { f } of intersecciones) {
          const dp = f.properties || {};
          const campo = candS.find(k => esValorUtil(dp[k])) || Object.keys(dp).find(k => rxS.test(k) && esValorUtil(dp[k]));
          if (campo) { serie = decodificar(campo, dp[campo]); fuentePorCampo.serie = 'CIREN'; break; }
        }
      }
    } catch (e) {
      if (e.message !== '__sin_capa_ciren__') debug.push({ paso:'caracteristicas-error', error: e.message });
    }

    let respPlantaciones = null;
    let respFruticolaNota = '';
    let respCapaFrut = null;
    // 6c) SIT RURAL (visor.sitrural.cl/geoserver): capa "Suelos" de la comuna.
    // El GetCapabilities trae ~miles de capas organizadas por comuna (workspace tipo
    // "galvarino-sigcra"). El nombre tecnico es un codigo; la palabra "Suelos" va en
    // el <Title>. Se busca por titulo Y nombre, y la comuna por el prefijo/titulo.
    try {
      const SIT_WFS = 'https://visor.sitrural.cl/geoserver/ows';
      const cacheVencido = !cacheSitrural.capas || !cacheSitrural.capas.length ||
                           (Date.now() - cacheSitrural.desde) > CACHE_SIT_MS;
      if (cacheVencido) {
        let capas = [], rcStatus = 0, errCap = null;
        // Hasta 3 intentos: SIT Rural responde lento o falla de forma intermitente
        for (let intento = 1; intento <= 3 && !capas.length && !(cortes.SITRURAL > Date.now()); intento++) {
          try {
            const rc = await fetch(SIT_WFS + '?service=WFS&version=1.0.0&request=GetCapabilities');
            rcStatus = rc.status;
            const xml = await rc.text();
            const rxFT = /<FeatureType[^>]*>([\s\S]*?)<\/FeatureType>/g;
            let mft;
            while ((mft = rxFT.exec(xml)) !== null) {
              const bloque = mft[1];
              const n = (bloque.match(/<Name>([^<]+)<\/Name>/) || [])[1] || '';
              const t = (bloque.match(/<Title>([^<]*)<\/Title>/) || [])[1] || '';
              if (n) capas.push({ n, t });
            }
            if (!capas.length) { errCap = 'respuesta sin capas (status ' + rc.status + ', ' + xml.length + ' bytes)'; await new Promise(r => setTimeout(r, 1500)); }
          } catch (e) { errCap = e.message; await new Promise(r => setTimeout(r, 1500)); }
        }
        if (capas.length) {
          cacheSitrural.capas = capas; cacheSitrural.desde = Date.now();
        } else {
          // No se guarda nada: el proximo Suelos Auto volvera a intentar.
          debug.push({ paso:'sitrural-catalogo-fallo', error: errCap,
            nota: 'SIT Rural no entrego su catalogo de capas. Se reintentara en la proxima consulta. Si persiste, su servidor esta caido.' });
          if (cacheSitrural.capas && cacheSitrural.capas.length) capas = cacheSitrural.capas; // usar el anterior aunque este vencido
        }
        const rc = { status: rcStatus };
        const soloSuelos = capas.filter(x => /suelo/i.test(x.t) || /suelo/i.test(x.n));
        debug.push({ paso:'sitrural-capas', status: rc.status, totalCapas: capas.length,
          capasSuelos: soloSuelos.length, ejemplos: soloSuelos.slice(0, 10).map(x => x.n + ' | ' + x.t) });
      }

      const objetivoCom = normU(comuna).replace(/\s+/g, '');
      // SIT Rural abrevia nombres de comuna ("Q.de Tilcoco", "Sn.Gregorio", "Pto.Natales"):
      // ademas del nombre completo, se calza por la palabra distintiva de la comuna.
      const GENERICAS = ['SAN','SANTA','SANTO','PUERTO','VILLA','ALTO','ALTA','BAJO','NUEVA','NUEVO','LA','EL','LOS','LAS','DE','DEL','RIO'];
      const palabraClave = (normU(comuna).split(' ').filter(w => w && !GENERICAS.includes(w))
        .sort((x, y) => y.length - x.length)[0]) || '';
      const esDeLaComuna = (x) => {
        const nn = normU(x.n).replace(/[\s_\-\.]/g, '');
        const tt = normU(x.t).replace(/[\s_\-\.]/g, '');
        if (nn.includes(objetivoCom) || tt.includes(objetivoCom)) return true;
        if (palabraClave.length >= 4 && (nn.includes(palabraClave) || tt.includes(palabraClave))) return true;
        // Ultimo recurso: comparar sin las diferencias ortograficas entre fuentes
        const objFon = claveFonetica(comuna);
        if (objFon.length >= 5 && (claveFonetica(x.n).includes(objFon) || claveFonetica(x.t).includes(objFon))) return true;
        return false;
      };
      const esSuelo = (x) => /suelo/i.test(x.t) || /suelo/i.test(x.n);
      // Prioridad: estudio agrologico ("Suelos <comuna>") > aptitud > cat. de uso/vegetacion
      const puntaje = (x) => {
        const t = normU(x.t);
        let p = 0;
        if (/^SUELOS?\b/.test(t)) p += 100;
        if (/AGROLOG|SERIE/.test(t)) p += 60;
        if (/APTITUD/.test(t)) p += 20;
        if (/USO|VEGET|CAT\.?/.test(t)) p -= 40;
        if (/-desa:/i.test(x.n)) p -= 5; // espacio de pruebas de SIT Rural: solo si no hay otra igual
        return p;
      };
      const candidatasSit = (cacheSitrural.capas || [])
        .filter(x => esSuelo(x) && esDeLaComuna(x))
        .sort((a, b) => puntaje(b) - puntaje(a));
      debug.push({ paso:'sitrural-candidatas', comuna: comuna,
        capas: candidatasSit.slice(0, 8).map(x => puntaje(x) + ' | ' + x.n + ' | ' + x.t) });

      const bbS = turf.bbox(predio);
      const centro = turf.centroid(predio).geometry.coordinates; // [lon, lat]
      let usadaSit = null, featsSit = null;

      const traerJson = async (url, etiqueta) => {
        try {
          const r = await fetch(url);
          const txt = await r.text();
          try {
            const j = JSON.parse(txt);
            debug.push({ paso:'sitrural-intento', intento: etiqueta, status: r.status, features: (j.features||[]).length });
            return j;
          } catch(e) {
            debug.push({ paso:'sitrural-intento', intento: etiqueta, status: r.status,
              respuesta: txt.substring(0, 400).replace(/\s+/g,' ') });
            return null;
          }
        } catch (e) {
          debug.push({ paso:'sitrural-intento', intento: etiqueta, error: e.message });
          return null;
        }
      };

      // ── Clasificacion SII (fiscal): capa "Propiedades rurales <comuna>" de SIT Rural.
      // Verificado contra el servidor: los campos rieN/secN NO existen en CIREN
      // (su capa de propiedades solo trae rol y comuna); viven unicamente en esta
      // capa del geoserver de SIT Rural, la misma tabla que muestra el visor.
      try {
        if (!clasesSIIfiscal) {
          const candPropSit = (cacheSitrural.capas || [])
            .filter(x => /propiedad/i.test(x.t + ' ' + x.n) && esDeLaComuna(x))
            .slice(0, 2);
          debug.push({ paso:'sitrural-prop-fiscal-capas', capas: candPropSit.map(x => x.n + ' | ' + x.t) });
          for (const cp of candPropSit) {
            let geomP = 'the_geom';
            try {
              const rdp = await fetch(SIT_WFS + '?service=WFS&version=1.0.0&request=DescribeFeatureType&typeName=' + encodeURIComponent(cp.n));
              const xsdp = await rdp.text();
              const rxElP = /<xsd:element[^>]*name="([^"]+)"[^>]*type="([^"]+)"[^>]*>/g;
              let mp;
              while ((mp = rxElP.exec(xsdp)) !== null) {
                if (/gml:/.test(mp[2]) && /Geometry|Point|Polygon|Line|Surface|Curve/i.test(mp[2])) geomP = mp[1];
              }
            } catch (e) {}
            const baseP = SIT_WFS + '?service=WFS&request=GetFeature&typeName=' + encodeURIComponent(cp.n) +
              '&outputFormat=application/json&maxFeatures=200';
            const intentosP = [
              ['1.0 BBOX+CRS', baseP + '&version=1.0.0&srsName=EPSG:4326&CQL_FILTER=' +
                encodeURIComponent("BBOX(" + geomP + "," + bbS[0] + "," + bbS[1] + "," + bbS[2] + "," + bbS[3] + ",'EPSG:4326')")],
              ['1.1 bbox lon-lat', baseP + '&version=1.1.0&srsName=EPSG:4326&bbox=' + [bbS[0], bbS[1], bbS[2], bbS[3], 'EPSG:4326'].join(',')],
              ['1.1 bbox lat-lon', baseP + '&version=1.1.0&srsName=EPSG:4326&bbox=' + [bbS[1], bbS[0], bbS[3], bbS[2], 'urn:x-ogc:def:crs:EPSG:4326'].join(',')]
            ];
            let featsP = null;
            for (const [etq, url] of intentosP) {
              const j = await traerJson(url, 'fiscal ' + cp.t + ' | ' + etq);
              if (j && j.features && j.features.length) { featsP = j.features; break; }
            }
            if (!featsP) continue;
            // El registro correcto es el poligono que mas se superpone con el predio CIREN
            let mejorP = null;
            for (const f of featsP) {
              try {
                const inter = turf.intersect(turf.featureCollection([predio, f]));
                if (!inter) continue;
                const ha = turf.area(inter) / 10000;
                if (ha < 0.05) continue;
                if (!mejorP || ha > mejorP.ha) mejorP = { f, ha };
              } catch (e) {}
            }
            if (!mejorP) {
              for (const f of featsP) {
                try { if (turf.booleanPointInPolygon(turf.point(centro), f)) { mejorP = { f, ha: 0 }; break; } } catch (e) {}
              }
            }
            if (!mejorP) { debug.push({ paso:'sitrural-prop-fiscal', capa: cp.t, nota:'ningun poligono coincide con el predio' }); continue; }
            const pf = mejorP.f.properties || {};
            const riegoF = {}, secanoF = {};
            let totF = 0;
            for (let ci = 1; ci <= 8; ci++) {
              if (ci <= 4) {
                const kR = Object.keys(pf).find(k => new RegExp('^rie' + ci + 'rea', 'i').test(k));
                const vR = kR ? (parseFloat(String(pf[kR]).replace(',', '.')) || 0) : 0;
                if (vR > 0) { riegoF[ROMSII[ci-1]] = Math.round(vR*100)/100; totF += vR; }
              }
              const kS = Object.keys(pf).find(k => new RegExp('^sec' + ci + 'rea', 'i').test(k));
              const vS = kS ? (parseFloat(String(pf[kS]).replace(',', '.')) || 0) : 0;
              if (vS > 0) { secanoF[ROMSII[ci-1]] = Math.round(vS*100)/100; totF += vS; }
            }
            debug.push({ paso:'sitrural-prop-fiscal', capa: cp.t, solapeHa: Math.round(mejorP.ha*100)/100,
              nombrePredio: pf.nompredrea || pf.nompred || pf.nombre || null, totalFiscal: Math.round(totF*100)/100,
              camposEjemplo: Object.keys(pf).slice(0, 30) });
            if (totF > 0) {
              clasesSIIfiscal = { riego: riegoF, secano: secanoF, total: Math.round(totF*100)/100 };
              break;
            }
          }
        }
      } catch (e) { debug.push({ paso:'sitrural-prop-fiscal-error', error: e.message }); }

      for (const cand of candidatasSit.slice(0, 2)) {
        // 1) Preguntar al servidor el nombre real del campo de geometria y los atributos
        let geomName = 'the_geom';
        try {
          const rd = await fetch(SIT_WFS + '?service=WFS&version=1.0.0&request=DescribeFeatureType&typeName=' + encodeURIComponent(cand.n));
          const xsd = await rd.text();
          const campos = [];
          const rxEl = /<xsd:element[^>]*name="([^"]+)"[^>]*type="([^"]+)"[^>]*>/g;
          let me;
          while ((me = rxEl.exec(xsd)) !== null) {
            campos.push(me[1] + ':' + me[2]);
            if (/gml:/.test(me[2]) && /Geometry|Point|Polygon|Line|Surface|Curve/i.test(me[2])) geomName = me[1];
          }
          debug.push({ paso:'sitrural-describe', capa: cand.t, geometria: geomName, atributos: campos.slice(0, 40) });
        } catch (e) { debug.push({ paso:'sitrural-describe', capa: cand.t, error: e.message }); }

        const base = SIT_WFS + '?service=WFS&request=GetFeature&typeName=' + encodeURIComponent(cand.n) +
          '&outputFormat=application/json&maxFeatures=300';

        // 2) Metodos de filtro espacial en cascada hasta que uno funcione
        const intentos = [
          ['1.0 BBOX+CRS',   base + '&version=1.0.0&srsName=EPSG:4326&CQL_FILTER=' +
            encodeURIComponent("BBOX(" + geomName + "," + bbS[0] + "," + bbS[1] + "," + bbS[2] + "," + bbS[3] + ",'EPSG:4326')")],
          ['1.0 BBOX ampliado', base + '&version=1.0.0&srsName=EPSG:4326&CQL_FILTER=' +
            encodeURIComponent("BBOX(" + geomName + "," + (bbS[0]-0.002) + "," + (bbS[1]-0.002) + "," + (bbS[2]+0.002) + "," + (bbS[3]+0.002) + ",'EPSG:4326')")],
          ['1.1 bbox lon-lat', base + '&version=1.1.0&srsName=EPSG:4326&bbox=' + [bbS[0], bbS[1], bbS[2], bbS[3], 'EPSG:4326'].join(',')],
          ['1.1 bbox lat-lon', base + '&version=1.1.0&srsName=EPSG:4326&bbox=' + [bbS[1], bbS[0], bbS[3], bbS[2], 'urn:x-ogc:def:crs:EPSG:4326'].join(',')]
        ];
        for (const [etiqueta, url] of intentos) {
          const j = await traerJson(url, cand.t + ' | ' + etiqueta);
          if (j && j.features && j.features.length) { usadaSit = cand; featsSit = j.features; break; }
        }
        if (featsSit) break;
      }

      if (featsSit) {
        debug.push({ paso:'sitrural-suelos', capa: usadaSit.t, features: featsSit.length,
          camposEjemplo: Object.keys(featsSit[0].properties || {}) });
        const interSit = [];
        for (const f of featsSit) {
          try {
            const inter = turf.intersect(turf.featureCollection([predio, f]));
            if (!inter) continue;
            const ha = turf.area(inter) / 10000;
            if (ha < 0.005) continue;
            interSit.push({ f, ha });
          } catch(e) {}
        }
        interSit.sort((a, b) => b.ha - a.ha);
        debug.push({ paso:'sitrural-interseccion', poligonos: interSit.length,
          propsDominante: interSit.length ? interSit[0].f.properties : null });

        if (interSit.length) {
          const util = v => v !== null && v !== undefined && String(v).trim() !== '' && String(v).trim() !== '0';
          // Cubre nombres descriptivos (pendiente) y nombres CIREN de shapefile (textpend1, textph2, textapag1...)
          const OBJ_SIT = [
            ['pendiente',    /PEND/i,                    null],
            ['profundidad',  /PROF/i,                    null],
            ['erosion',      /EROS/i,                    null],
            ['pedregosidad', /PEDR|PIEDR/i,              null],
            ['drenaje',      /DREN/i,                    null],
            ['textura',      /TEXTURA|TEXTTEXT|DESCTEXT/i, null],
            ['ph',           /(^|_)PH(_|\d|$)|TEXTPH/i,  null],
            ['aptitud',      /DESCAPAG|APTITUD|APT|APAG|AGRICOLA/i, /FRUT|APTF|DESRAPAG/i]
          ];
          // "Casi plana (1 a 3 %)": combina los campos dobles _1/_2 de SIT Rural
          // y convierte MAYUSCULAS SOSTENIDAS a formato de oracion
          const fmtVal = (v) => {
            v = String(v).trim();
            if (v.length > 2 && v === v.toUpperCase() && /[A-ZÁÉÍÓÚÑ]/.test(v)) {
              v = v.charAt(0).toUpperCase() + v.slice(1).toLowerCase();
            }
            return v;
          };
          const tomar = (rx, evitar) => {
            const buscarEn = (permitirEvitado) => {
              for (const { f } of interSit) {
                const dp = f.properties || {};
                const claves = Object.keys(dp)
                  .filter(k => rx.test(k) && (permitirEvitado || !evitar || !evitar.test(k)) && util(dp[k]))
                  .sort();
                if (claves.length) {
                  const v1 = fmtVal(dp[claves[0]]);
                  const v2 = claves[1] && util(dp[claves[1]]) ? fmtVal(dp[claves[1]]) : '';
                  // No combinar cuando el primer valor ya es una oracion completa
                  if (v1.length > 60 || /\. /.test(v1)) return v1;
                  return (v2 && v2.toLowerCase() !== v1.toLowerCase()) ? (v1 + ' (' + v2 + ')') : v1;
                }
              }
              return '';
            };
            return buscarEn(false) || (evitar ? buscarEn(true) : '');
          };
          let algunaSit = false;
          for (const [clave, rx, evitar] of OBJ_SIT) {
            const v = tomar(rx, evitar);
            if (v) { caracteristicas[clave] = v; algunaSit = true; fuentePorCampo.caracteristicas = 'SIT Rural'; }
          }
          // Series de suelo del predio: puede haber varias (ej. "Perquenco, Metrenco 1, Metrenco 5").
          // Se recorren TODOS los poligonos que tocan el predio, se agrupan por serie+variacion
          // y se ordenan por superficie (la dominante primero).
          const rxSerie = /SERI/i; // cubre nombseri, serie, nom_serie, textserie
          const seriesHa = {};
          for (const { f, ha } of interSit) {
            const dp = f.properties || {};
            const kSerie = Object.keys(dp).filter(k => rxSerie.test(k) && !/SIMB/i.test(k) && util(dp[k])).sort()[0];
            if (!kSerie) continue;
            let nombre = fmtVal(dp[kSerie]);
            // Variacion de la serie (ej. simbolo "PQC-1" -> "Perquenco 1")
            const kVari = Object.keys(dp).filter(k => /VARI/i.test(k) && util(dp[k])).sort()[0];
            if (kVari) {
              const suf = String(dp[kVari]).trim().split('-')[1];
              if (suf) nombre += ' ' + suf;
            }
            seriesHa[nombre] = (seriesHa[nombre] || 0) + ha;
          }
          const listaSeries = Object.entries(seriesHa).sort((x, y) => y[1] - x[1]).map(e => e[0]);
          if (listaSeries.length) { serie = listaSeries.join(', '); fuentePorCampo.serie = 'SIT Rural'; }
          debug.push({ paso:'sitrural-series', series: Object.entries(seriesHa).map(e => e[0] + ' (' + (Math.round(e[1]*10)/10) + ' ha)') });

          // Clase de capacidad de uso (I a VIII): mismo criterio que la capa CIREN principal
          // (campo cuyo nombre calza con /capac|cus|clase|us[oe]?$/i Y cuyo valor decodifica a
          // numero romano I-VIII), aplicado sobre CADA poligono para sumar hectareas por clase.
          if (!Object.keys(clases).length) {
            const rxClase = /capac|cus|clase|us[oe]?$/i;
            for (const { f, ha } of interSit) {
              const dp = f.properties || {};
              const kClase = Object.keys(dp).find(k => rxClase.test(k) && claseDesdeTexto(dp[k]));
              if (!kClase) continue;
              const cl = claseDesdeTexto(dp[kClase]);
              if (cl) clases[cl] = (clases[cl] || 0) + ha;
            }
            if (Object.keys(clases).length) { fuentePorCampo.clases = 'SIT Rural'; debug.push({ paso:'sitrural-clases', clases }); }
          }
          if (algunaSit) debug.push({ paso:'sitrural-ok', caracteristicas, serie });
        }
      }

      // Respaldo si SIT Rural no entrega los frutales: el mismo catastro publicado en el servidor de CIREN.
      // Trae el dibujo y la especie de cada cuartel, pero no variedad, año ni numero de arboles.
      let notaRespaldoFrut = '', cirenSinFrutales = '';
      const frutalesCIREN = async () => {
        try {
          const URL_F = CIREN_BASE + '/IDEMINAGRI/CATASTRO_FRUTICOLA/MapServer';
          const jl = await (await fetch(URL_F + '?f=json')).json();
          const capaF = (jl.layers || []).find(l => /PRODUCTORES FRUTICOLAS/.test(normU(l.name)) && capa.kw.some(k => normU(l.name).includes(normU(k))));
          if (!capaF) { debug.push({ paso:'fruticola-ciren', nota:'sin capa de productores fruticolas para la region' }); return null; }
          const jc = await (await fetch(URL_F + '/' + capaF.id + '/query?geometry=' + bbS.join(',') + '&geometryType=esriGeometryEnvelope&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=*&returnGeometry=true&outSR=4326&f=geojson')).json();
          if (!jc || !Array.isArray(jc.features)) { debug.push({ paso:'fruticola-ciren', capa: capaF.name, error:'respuesta sin datos' }); return null; }
          const feats = jc.features.filter(f => f && f.geometry).map(f => {
            const esp = Object.keys(f.properties || {}).filter(k => /^especie/i.test(k)).sort().map(k => String(f.properties[k] || '').trim()).filter(Boolean);
            return { ...f, properties: { descespe: [...new Set(esp)].join(' / ') } };
          });
          debug.push({ paso:'fruticola-ciren', capa: capaF.name, features: feats.length });
          if (!feats.length) cirenSinFrutales = capaF.name.replace(/\s*\/\/\s*/g, ', ');
          if (feats.length) notaRespaldoFrut = 'Plantaciones segun ' + capaF.name.replace(/\s*\/\/\s*/g, ', ') + ': trae especie y superficie. Variedad, año y numero de arboles ' + ((cacheSitrural.capas || []).length && !respCapaFrut ? 'no estan publicados en SIT Rural para esta comuna: completalos a mano.' : 'estan en SIT Rural, que no respondio: vuelve a apretar Suelos Auto en unos minutos para completarlos.');
          return feats.length ? { features: feats } : null;
        } catch (e) { debug.push({ paso:'fruticola-ciren', error: e.message }); return null; }
      };

      // 6d) Catastro Fruticola CIREN (SIT Rural): cuarteles frutales dentro del predio
      try {
        // Se busca en el titulo Y en el nombre tecnico: algunas comunas publican la capa
        // sin titulo descriptivo, y antes esas quedaban fuera.
        const capaSitFrut = (cacheSitrural.capas || []).find(x => /FRUT/i.test(x.t + ' ' + x.n) && esDeLaComuna(x));
        // Sin capa en SIT Rural (o con SIT Rural caido) se sigue igual, con el respaldo de CIREN
        const capaFrut = capaSitFrut || { n: '', t: 'sin capa en SIT Rural' };
        const sitCaido = !(cacheSitrural.capas || []).length;
        const otrasFrut = (cacheSitrural.capas || []).filter(x => /FRUT/i.test(x.t + ' ' + x.n)).slice(0, 6).map(x => x.n + ' | ' + x.t);
        if (capaSitFrut) respCapaFrut = capaSitFrut.n;
        debug.push({ paso:'fruticola-capa', comuna: comuna,
          capa: capaSitFrut ? (capaFrut.n + ' | ' + capaFrut.t) : sitCaido ? 'SIT RURAL SIN CATALOGO' : 'SIN CATASTRO FRUTICOLA PARA LA COMUNA',
          capasFruticolasDisponibles: capaSitFrut ? undefined : otrasFrut });
        if (capaFrut) {
          let geomF = 'thegeom';
          if (capaSitFrut) try {
            const rdf = await fetch(SIT_WFS + '?service=WFS&version=1.0.0&request=DescribeFeatureType&typeName=' + encodeURIComponent(capaFrut.n));
            const xsdf = await rdf.text();
            const rxElF = /<xsd:element[^>]*name="([^"]+)"[^>]*type="([^"]+)"[^>]*>/g;
            let mf;
            while ((mf = rxElF.exec(xsdf)) !== null) {
              if (/gml:/.test(mf[2]) && /Geometry|Point|Polygon|Line|Surface|Curve/i.test(mf[2])) geomF = mf[1];
            }
          } catch (e) {}
          const baseF = SIT_WFS + '?service=WFS&request=GetFeature&typeName=' + encodeURIComponent(capaFrut.n) +
            '&outputFormat=application/json&maxFeatures=500';
          // Cascada de metodos de filtro espacial, igual que en la capa de suelos: si el
          // servidor rechaza uno, se intenta el siguiente en vez de quedar en silencio.
          const intentosF = [
            ['1.0 BBOX+CRS', baseF + '&version=1.0.0&srsName=EPSG:4326&CQL_FILTER=' +
              encodeURIComponent("BBOX(" + geomF + "," + bbS[0] + "," + bbS[1] + "," + bbS[2] + "," + bbS[3] + ",'EPSG:4326')")],
            ['1.0 BBOX ampliado', baseF + '&version=1.0.0&srsName=EPSG:4326&CQL_FILTER=' +
              encodeURIComponent("BBOX(" + geomF + "," + (bbS[0]-0.003) + "," + (bbS[1]-0.003) + "," + (bbS[2]+0.003) + "," + (bbS[3]+0.003) + ",'EPSG:4326')")],
            ['1.1 bbox lon-lat', baseF + '&version=1.1.0&srsName=EPSG:4326&bbox=' + [bbS[0], bbS[1], bbS[2], bbS[3], 'EPSG:4326'].join(',')],
            ['1.1 bbox lat-lon', baseF + '&version=1.1.0&srsName=EPSG:4326&bbox=' + [bbS[1], bbS[0], bbS[3], bbS[2], 'urn:x-ogc:def:crs:EPSG:4326'].join(',')],
          ];
          let jf = null;
          for (const [etq, url] of (capaSitFrut ? intentosF : [])) {
            const r = await traerJson(url, 'fruticola ' + capaFrut.t + ' | ' + etq);
            if (r && r.features && r.features.length) { jf = r; debug.push({ paso:'fruticola-metodo', funciono: etq, features: r.features.length }); break; }
          }

          // ── Respaldo decisivo ──────────────────────────────────────────────
          // Si el filtro espacial devuelve 0 SIN error, puede que el servidor no lo
          // este aplicando bien (capa en otra proyeccion, indice espacial ausente).
          // Se trae entonces la capa completa de la comuna, acotada, y el cruce con el
          // predio se hace aca con turf, que no depende del servidor.
          if (!jf && capaSitFrut) {
            const rComp = await traerJson(SIT_WFS + '?service=WFS&request=GetFeature&typeName=' +
              encodeURIComponent(capaFrut.n) + '&outputFormat=application/json&version=1.0.0&srsName=EPSG:4326&maxFeatures=6000',
              'fruticola ' + capaFrut.t + ' | capa completa (cruce local)');
            if (rComp && rComp.features && rComp.features.length) {
              // Filtro previo por caja para no intersectar miles de poligonos
              const cerca = rComp.features.filter(f => {
                try {
                  const b = turf.bbox(f);
                  return !(b[2] < bbS[0] - 0.004 || b[0] > bbS[2] + 0.004 || b[3] < bbS[1] - 0.004 || b[1] > bbS[3] + 0.004);
                } catch (e) { return false; }
              });
              // Verificacion de coordenadas: distingue "no hay cuarteles aqui" de
              // "la capa viene en otro sistema de coordenadas y por eso nada calza".
              let muestraCoord = null, mismoSistema = null;
              try {
                const c0 = turf.bbox(rComp.features[0]);
                muestraCoord = [Math.round(c0[0]*100)/100, Math.round(c0[1]*100)/100];
                mismoSistema = (c0[0] >= -180 && c0[0] <= 180 && c0[1] >= -90 && c0[1] <= 90);
              } catch (e) {}
              debug.push({ paso:'fruticola-cruce-local', enLaComuna: rComp.features.length, cercaDelPredio: cerca.length,
                coordenadasDeLaCapa: muestraCoord, enGradosComoElPredio: mismoSistema,
                nota: cerca.length ? 'El filtro espacial del servidor fallaba: el cruce se resolvio localmente.'
                  : (mismoSistema === false
                      ? 'ATENCION: la capa fruticola NO viene en grados (lat/lon), por eso ningun cuartel calza con el predio. Es un problema de proyeccion del geoservidor, no ausencia de plantaciones.'
                      : 'La capa tiene cuarteles en la comuna, pero ninguno se ubica sobre este predio: el predio no registra plantaciones en el catastro fruticola CIREN.') });
              if (cerca.length) jf = { features: cerca };
            } else {
              debug.push({ paso:'fruticola-capa-vacia', nota:'La capa fruticola de la comuna no devolvio ningun poligono.' });
            }
          }

          if (!jf && !debug.some(x => x.paso === 'fruticola-cruce-local')) jf = await frutalesCIREN();
          if (!jf) {
            const dc = debug.find(x => x.paso === 'fruticola-cruce-local');
            respFruticolaNota = (dc && dc.enGradosComoElPredio === false)
              ? 'No se pudo cruzar el catastro fruticola: la capa de ' + comuna + ' viene en un sistema de coordenadas distinto al del predio. Revisa las plantaciones en el visor de SIT Rural e ingresalas manualmente.'
              : (dc && dc.enLaComuna > 0
                  ? 'Se revisaron los ' + dc.enLaComuna + ' cuarteles frutales catastrados en ' + comuna + ' y ninguno se ubica dentro de este predio: no registra plantaciones en el catastro fruticola CIREN. Si el predio tiene frutales, agregalos manualmente.'
                  : cirenSinFrutales ? 'SIT Rural no entrego datos y el catastro de CIREN (' + cirenSinFrutales + ') no registra plantaciones en este predio. Si tiene frutales, agregalos manualmente.'
                  : 'No se pudieron consultar las plantaciones: ni SIT Rural ni CIREN respondieron. Esto NO significa que el predio no tenga frutales. Vuelve a apretar Suelos Auto en unos minutos, o agregalas manualmente.');
            debug.push({ paso:'fruticola-sin-resultado', geometriaDetectada: geomF, avisoAlTasador: respFruticolaNota });
          }
          if (jf && jf.features && jf.features.length) {
            debug.push({ paso:'fruticola-campos', campos: Object.keys(jf.features[0].properties || {}) });
            const utilF = v => v !== null && v !== undefined && String(v).trim() !== '';
            const buscarF = (dp, rx) => { const k = Object.keys(dp).filter(x => rx.test(x) && utilF(dp[x])).sort()[0]; return k ? String(dp[k]).trim() : ''; };
            const grupos = {};
            let nInter = 0, nCentro = 0, nFuera = 0, nError = 0;
            const haOficial = (f) => {
              const dp = f.properties || {};
              const k = Object.keys(dp).find(x => /SUP/i.test(x) && String(dp[x]).trim() !== '');
              return (k ? parseFloat(String(dp[k]).replace(',', '.')) : 0) || 0;
            };
            // Un cuartel con variedades mezcladas viene repetido (mismo dibujo, una fila por variedad): su superficie
            // se reparte segun la superficie oficial de cada variedad; sin esto se contaba completa por cada una.
            const claveDibujo = (f) => JSON.stringify((f.geometry || {}).coordinates || f.id || Math.random());
            const mezcla = {};
            for (const f of jf.features) { const k = claveDibujo(f); (mezcla[k] = mezcla[k] || []).push(haOficial(f)); }
            const parteDe = (f) => {
              const g = mezcla[claveDibujo(f)] || [];
              if (g.length < 2) return 1;
              const tot = g.reduce((a, b) => a + b, 0);
              return tot > 0 && g.every(x => x > 0) ? haOficial(f) / tot : 1 / g.length;
            };
            const mezclados = Object.values(mezcla).filter(g => g.length > 1).length;
            if (mezclados) debug.push({ paso:'fruticola-variedades-mezcladas', cuarteles: mezclados, nota:'La superficie de cada cuartel se repartio entre sus variedades.' });
            for (const f of jf.features) {
              let ha = 0;               // superficie del cuartel DENTRO del rol (recortada)
              let haCuartel = 0;        // superficie total del cuartel (para prorratear arboles)
              let dentro = false;
              let recortado = false;
              // Superficie total del cuartel (geometrica; sirve para el prorrateo de arboles)
              try { haCuartel = turf.area(f) / 10000; } catch (e) { haCuartel = 0; }
              // 1) Interseccion geometrica exacta: recorta el cuartel al poligono del rol.
              //    Esta es la superficie REAL de plantacion que pertenece a este predio.
              try {
                const inter = turf.intersect(turf.featureCollection([predio, f]));
                if (inter) {
                  ha = turf.area(inter) / 10000;
                  if (ha >= 0.005) { dentro = true; recortado = true; nInter++; }
                }
              } catch (e) {
                nError++;
                // Respaldo geometrico ante error de interseccion: buffer(0) repara la geometria
                try {
                  const f2 = turf.buffer(f, 0, { units: 'meters' });
                  const inter2 = turf.intersect(turf.featureCollection([predio, f2]));
                  if (inter2) {
                    ha = turf.area(inter2) / 10000;
                    if (ha >= 0.005) { dentro = true; recortado = true; nInter++; }
                  }
                } catch (e3) {}
              }
              // 2) Respaldo SOLO si no se pudo recortar geometricamente. En ese caso se
              //    acota la superficie a lo que fisicamente cabe en el rol para no inflar.
              if (!dentro) {
                try {
                  if (turf.booleanPointInPolygon(turf.centroid(f), predio)) {
                    const haC = haOficial(f) || haCuartel;
                    // Nunca atribuir al rol mas superficie que la del propio predio disponible
                    ha = Math.min(haC, superficieHa || haC);
                    dentro = true; nCentro++;
                  }
                } catch (e2) {}
              }
              if (!dentro) { nFuera++; continue; }
              const dp = f.properties || {};
              const especie = buscarF(dp, /ESPE/i);
              if (!especie) continue;
              const variedad = buscarF(dp, /VARI/i);
              const anio = buscarF(dp, /ANO|AGNO|PLANT/i).replace(/[^0-9]/g, '').substring(0, 4);
              const arbCuartel = parseFloat(buscarF(dp, /ARBO|N_?ARB/i)) || 0;
              // Arboles proporcionales a la fraccion del cuartel que cae dentro del rol
              const fraccion = (recortado && haCuartel > 0) ? Math.min(1, ha / haCuartel) : 1;
              const arboles = arbCuartel * fraccion;
              const clave = especie + '|' + variedad + '|' + anio;
              if (!grupos[clave]) grupos[clave] = { especie, variedad, anio, arboles: 0, has: 0 };
              grupos[clave].arboles += arboles;
              grupos[clave].has += recortado ? ha * parteDe(f) : ha;
            }
            const haTotalRolCrudo = Object.values(grupos).reduce((a, g) => a + g.has, 0);
            // ── Tope de seguridad final ──────────────────────────────────────────
            // Por diseño, lo plantado NUNCA puede superar la superficie del propio rol.
            // El recorte geometrico de arriba deberia garantizarlo, pero si CIREN entrega
            // cuarteles con geometria degenerada, o el poligono del rol tiene algun defecto,
            // esto evita -pase lo que pase- que la valorizacion reciba una cifra imposible:
            // se reescala TODO proporcionalmente para que la suma calce con el predio.
            let capoSeguridad = false;
            if (superficieHa > 0 && haTotalRolCrudo > superficieHa * 1.02) {
              const factor = superficieHa / haTotalRolCrudo;
              Object.values(grupos).forEach(g => { g.has *= factor; g.arboles *= factor; });
              capoSeguridad = true;
            }
            const haTotalRol = Object.values(grupos).reduce((a, g) => a + g.has, 0);
            debug.push({ paso:'fruticola-cruce', porInterseccion: nInter, porCentro: nCentro, fuera: nFuera, erroresGeometria: nError,
              haTotalAntesDelTope: Math.round(haTotalRolCrudo * 100) / 100,
              haRecortadaAlRol: Math.round(haTotalRol * 100) / 100, superficiePredioHa: Math.round(superficieHa * 100) / 100,
              topeDeSeguridadAplicado: capoSeguridad,
              nota: capoSeguridad
                ? ('ATENCION: la suma cruda de cuarteles (' + haTotalRolCrudo.toFixed(2) + ' ha) superaba el predio (' + superficieHa.toFixed(2) + ' ha); se reescalo proporcionalmente. Revisar en terreno.')
                : (nCentro > 0 ? ('ATENCION: ' + nCentro + ' cuartel(es) no se pudieron recortar geometricamente y se acotaron a la superficie del predio.') : 'Todas las plantaciones fueron recortadas al poligono del rol.') });
            const plantaciones = Object.values(grupos)
              .sort((x, y) => y.has - x.has)
              .map(p => ({ ...p, arboles: Math.round(p.arboles), has: Math.round(p.has * 100) / 100 }));
            if (plantaciones.length) {
              respPlantaciones = plantaciones;
              if (notaRespaldoFrut) respFruticolaNota = notaRespaldoFrut;
              debug.push({ paso:'fruticola-ok', grupos: plantaciones.length, plantaciones });
            } else {
              // Buscar cuarteles COLINDANTES (a <250 m del predio): suelen ser de otro rol del mismo campo
              try {
                const zona = turf.buffer(predio, 0.25, { units: 'kilometers' });
                const cercanos = {};
                for (const f of jf.features) {
                  try {
                    if (!turf.booleanPointInPolygon(turf.centroid(f), zona)) continue;
                    const dp = f.properties || {};
                    const esp = buscarF(dp, /ESPE/i);
                    if (!esp) continue;
                    const k = (esp + ' ' + (buscarF(dp, /VARI/i) || '')).trim();
                    cercanos[k] = (cercanos[k] || 0) + (haOficial(f) || 0);
                  } catch (e2) {}
                }
                const lista = Object.entries(cercanos).map(e => e[0] + ' (' + (Math.round(e[1] * 10) / 10) + ' ha)');
                const dCruce = debug.find(x => x.paso === 'fruticola-cruce-local');
                if (dCruce && dCruce.enGradosComoElPredio === false) {
                  respFruticolaNota = 'No se pudo cruzar el catastro fruticola: la capa de la comuna viene en un sistema de coordenadas distinto. Revisa las plantaciones directamente en el visor de SIT Rural e ingresalas manualmente.';
                }
                respFruticolaNota = respFruticolaNota || (lista.length
                  ? ('El rol no contiene cuarteles frutales, pero hay plantaciones COLINDANTES a menos de 250 m: ' + lista.join(', ') + '. Suelen pertenecer a otro rol del mismo campo: en el visor SIT Rural haz clic sobre el cuartel con la capa Propiedades activa para ver su rol y agregalo como Rol 2, o ingresalas manualmente.')
                  : 'La comuna tiene catastro fruticola CIREN, pero el predio no registra cuarteles frutales.');
              } catch (e) {
                respFruticolaNota = 'La comuna tiene catastro fruticola CIREN, pero el predio no registra cuarteles frutales.';
              }
              debug.push({ paso:'fruticola-ok', grupos: 0, nota: respFruticolaNota });
            }
          }
        }
      } catch (e) { debug.push({ paso:'fruticola-error', error: e.message }); }
    } catch (e) { debug.push({ paso:'sitrural-error', error: e.message }); }

    if (dominante) {
      camposDominante = dominante.properties || {};
      debug.push({ paso:'dominante', ha: Math.round(dominanteHa*100)/100, propiedades: camposDominante });
    }
    Object.keys(clases).forEach(k => clases[k] = Math.round(clases[k] * 100) / 100);

    // 7) Uso actual del suelo y vegetacion (catastro CONAF/IDE) - descubrimiento automatico del servicio
    const usos = {};
    try {
      if (cacheUso.svc === null) {
        const rroot = await fetch(CIREN_BASE + '?f=json');
        const jroot = await rroot.json();
        const cand = (jroot.services || []).find(s => /USO.*(SUELO|VEGETA)|VEGETACION|CATASTRO.*USO/i.test(s.name));
        cacheUso.svc = cand ? cand.name : 'no-disponible';
        debug.push({ paso:'descubrir-uso', servicios: (jroot.services||[]).map(s=>s.name), elegido: cacheUso.svc });
      }
      if (cacheUso.svc && cacheUso.svc !== 'no-disponible') {
        if (!cacheUso.capas) {
          const rc = await fetch(CIREN_BASE + '/' + cacheUso.svc + '/MapServer?f=json');
          const jc = await rc.json();
          cacheUso.capas = jc.layers || [];
        }
        let capaUso = cacheUso.capas.find(l => capa.kw.some(k => normU(l.name).includes(k))) || cacheUso.capas[0];
        if (capaUso) {
          const bb2 = turf.bbox(predio);
          const urlUso = CIREN_BASE + '/' + cacheUso.svc + '/MapServer/' + capaUso.id +
            '/query?geometry=' + bb2.join(',') + '&geometryType=esriGeometryEnvelope&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=*&returnGeometry=true&outSR=4326&f=geojson';
          const ru = await fetch(urlUso);
          const gu = await ru.json();
          debug.push({ paso:'uso-suelo', capa: capaUso.name, features: (gu.features||[]).length,
            campos: gu.features && gu.features[0] ? Object.keys(gu.features[0].properties||{}) : [] });
          if (gu.features && gu.features.length) {
            const p0 = gu.features[0].properties || {};
            const claveUso = Object.keys(p0).find(k => /USO(_ACTUAL|_TIERRA)?$|USO_SUELO|SUBUSO/i.test(k) && typeof p0[k] === 'string' && p0[k].trim()) ||
                             Object.keys(p0).find(k => typeof p0[k] === 'string' && p0[k].trim().length > 3 && !/comu|regi|prov|fuente|nom_|cod/i.test(k));
            debug.push({ paso:'campo-uso', claveUso });
            if (claveUso) {
              for (const f of gu.features) {
                try {
                  const inter = turf.intersect(turf.featureCollection([predio, f]));
                  if (!inter) continue;
                  const ha = turf.area(inter) / 10000;
                  if (ha < 0.01) continue;
                  const uso = String(f.properties[claveUso]).trim();
                  usos[uso] = Math.round(((usos[uso] || 0) + ha) * 100) / 100;
                } catch(e) {}
              }
            }
          }
        }
      }
    } catch(e) { debug.push({ paso:'uso-error', error: e.message }); }

    // Diagnostico claro cuando las clases vienen vacias
    let notaClases = '';
    if (!Object.keys(clases).length && gsu.features && gsu.features.length) {
      const muestra = gsu.features[0].properties || {};
      notaClases = 'ATENCION: encontre ' + gsu.features.length + ' poligonos de suelo pero no pude leer la clase. Propiedades de muestra: ' + JSON.stringify(muestra).substring(0, 400);
      debug.push({ paso:'muestra-suelo', propiedades: muestra });
    } else if (!Object.keys(clases).length) {
      notaClases = 'Ni CIREN ni SIT Rural tienen datos de clase de suelo publicados para este predio (zona sin levantamiento agrologico disponible). Completa la clasificacion manualmente con el certificado de avaluo o criterio profesional en terreno.';
    }

    const ordenRom = ['I','II','III','IV','V','VI','VII','VIII'];
    const capacidadUso = ordenRom.filter(r => clases[r] > 0).join('-');
    let predioGeo = null;
    try {
      const simple = turf.simplify(predio, { tolerance: 0.00008, highQuality: false });
      predioGeo = simple.geometry;
    } catch (e) { try { predioGeo = predio.geometry; } catch (e2) {} }

    // Fuente REAL de los datos (honesto): puede ser solo CIREN, solo SIT Rural, o una
    // mezcla (ej. clase vino de SIT Rural pero uso de suelo vino de CONAF/CIREN aparte).
    const fuentesUsadas = [...new Set(Object.values(fuentePorCampo).filter(Boolean))];
    const fuenteSuelo = fuentesUsadas.length === 0 ? 'Sin datos de suelo' :
      fuentesUsadas.length === 1 ? fuentesUsadas[0] : fuentesUsadas.join(' + ');
    debug.push({ paso:'fuente-real-suelo', fuentePorCampo, resumen: fuenteSuelo });

    const kNom = Object.keys(propsRol).find(k => /^nompred|^nom_pred|^nombre/i.test(k));
    const nombrePredio = kNom ? String(propsRol[kNom] || '').trim() : '';
    debug.push({ paso:'nombre-predio', campo: kNom || 'no encontrado', valor: nombrePredio || null });

    res.json({ ok:true, superficieHa: superficieHa.toFixed(2), superficieSII: superficieSII, nombrePredio, predioGeo, clases, serie, usos, plantaciones: respPlantaciones, fruticolaNota: respFruticolaNota, capaFruticola: respCapaFrut, caracteristicas, camposDominante, capacidadUso, notaClases, bbox: turf.bbox(predio), capaSueloId: capaSuelo ? capaSuelo.id : null, capaPredioId: capa.id, clasesSIIfiscal, fuente:'CIREN - IDE Minagri (referencial)', fuenteSuelo, fuentePorCampo, debug });

  } catch (err) {
    console.error('Error /suelos-rol:', err);
    debug.push({ paso:'error-general', error: err.message });
    res.json({ ok:false, mensaje:'Error consultando CIREN: ' + err.message, debug });
  }
};
app.post('/suelos-rol', manejadorSuelos);

// ── Respaldo para "Solo KMZ": poligono del rol desde Catastral.cl (cartografia SII) ──
// La clave va en la variable de entorno CATASTRAL_KEY (Railway), nunca en el codigo.
const CATASTRAL_API = 'https://apiv2.catastral.cl';
const cacheCatastralComunas = { lista: null, desde: 0 };
app.post('/poligono-catastral', async (req, res) => {
  const { rol, comuna } = req.body || {};
  const key = process.env.CATASTRAL_KEY;
  if (!key) return res.json({ ok:false, mensaje:'Falta la clave de Catastral.cl en el servidor (variable CATASTRAL_KEY en Railway).' });
  const m = String(rol || '').trim().match(/^0*(\d+)\s*[-–/ ]\s*0*(\d+)$/);
  if (!m || !comuna) return res.json({ ok:false, mensaje:'El rol debe tener la forma manzana-predio, por ejemplo 123-45.' });
  try {
    const H = { 'X-API-Key': key };
    if (!cacheCatastralComunas.lista || Date.now() - cacheCatastralComunas.desde > 7 * 864e5) {
      const rc = await fetch(CATASTRAL_API + '/comunas', { headers: H });
      if (!rc.ok) return res.json({ ok:false, mensaje: (rc.status === 401 || rc.status === 403) ? 'Catastral.cl rechazó la clave (error ' + rc.status + '): no es válida o venció. Crea una nueva en catastral.cl y ponla en Railway, en la variable CATASTRAL_KEY.' : rc.status === 429 ? 'Se acabó el cupo diario de Catastral.cl. Vuelve a intentar mañana o sube al plan API Pro.' : 'Catastral.cl no respondió (' + rc.status + '). Intenta de nuevo en un rato.' });
      cacheCatastralComunas.lista = await rc.json(); cacheCatastralComunas.desde = Date.now();
    }
    const buscada = normU(comuna).replace(/[^A-Z ]/g, '');
    const lista = cacheCatastralComunas.lista;
    const c = lista.find(x => normU(x.nombre) === buscada) ||
              lista.find(x => { const n = normU(x.nombre); return n.includes(buscada) || buscada.includes(n); });
    if (!c) return res.json({ ok:false, mensaje:'Catastral.cl no reconoce la comuna "' + comuna + '".' });
    const rp = await fetch(CATASTRAL_API + '/predio/' + c.codigo + '/' + Number(m[1]) + '/' + Number(m[2]) + '/poligono', { headers: H });
    if (rp.status === 404) return res.json({ ok:false, mensaje:'Catastral.cl tampoco tiene el polígono de este rol.' });
    if (!rp.ok) return res.json({ ok:false, mensaje: (rp.status === 401 || rp.status === 403) ? 'Catastral.cl rechazó la clave (error ' + rp.status + '): no es válida, venció o tu plan no incluye polígonos. Revisa la clave en catastral.cl y en Railway (CATASTRAL_KEY).' : 'Catastral.cl respondió con error ' + rp.status + (rp.status === 429 ? ' (se acabó el cupo del día).' : '.') });
    const j = await rp.json();
    if (!j || !j.geometry) return res.json({ ok:false, mensaje:'Catastral.cl no trae geometría para este rol.' });
    res.json({ ok:true, predioGeo: j.geometry, superficieHa: ((j.geom_area_m2 || 0) / 10000).toFixed(2), comunaCatastral: c.nombre, fuente:'SII vía Catastral.cl (referencial)' });
  } catch (e) {
    res.json({ ok:false, mensaje:'No se pudo consultar Catastral.cl: ' + e.message });
  }
});
app.get('/suelos-rol', manejadorSuelos); // permite probar por link: /suelos-rol?rol=75-32&comuna=galvarino

// ──────── DIAGNOSTICO SIT RURAL v2 (abrir en el navegador: /diag-sitrural) ────────
// Lee el codigo de la pagina del visor SIT Rural y extrae las direcciones reales
// (API y geoservidor) que usa internamente, ademas de probar rutas candidatas.
app.get('/diag-sitrural', async (req, res) => {
  const salida = { version: 'v17' };
  const traer = async (url, comoTexto = true) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 20000);
    try {
      const r = await fetch(url, { signal: ctrl.signal, headers: { 'Accept': '*/*', 'User-Agent': 'Mozilla/5.0' } });
      clearTimeout(t);
      const texto = comoTexto ? await r.text() : '';
      return { status: r.status, tipo: r.headers.get('content-type') || '', texto };
    } catch (e) { clearTimeout(t); return { error: e.message, texto: '' }; }
  };

  // 1) Pagina principal del visor
  const base = 'https://visor.sitrural.cl';
  const pag = await traer(base + '/mapa');
  salida.mapa = { status: pag.status, tipo: pag.tipo, largo: pag.texto.length };

  const urlsAbs = [...new Set((pag.texto.match(/https?:\/\/[^"'\s<>\\)]+/g) || []))].slice(0, 40);
  salida.urlsEnPagina = urlsAbs;

  const scripts = [...new Set((pag.texto.match(/src\s*=\s*["']([^"']+\.js[^"']*)["']/g) || [])
    .map(s => s.replace(/src\s*=\s*["']/, '').replace(/["']$/, '')))].slice(0, 6);
  salida.scripts = scripts;

  // 2) Leer los archivos JS del visor y extraer pistas
  salida.pistas = [];
  for (const s of scripts) {
    const urlS = s.startsWith('http') ? s : base + (s.startsWith('/') ? s : '/' + s);
    const js = await traer(urlS);
    if (js.error || !js.texto) { salida.pistas.push({ script: urlS, error: js.error || 'vacio' }); continue; }
    const urls = [...new Set((js.texto.match(/https?:\/\/[^"'\s\\)]+/g) || []))].slice(0, 30);
    const rutas = [...new Set((js.texto.match(/["'`]\/[a-zA-Z0-9_\-]{2,40}\/[a-zA-Z0-9_\-]{2,50}["'`]/g) || [])
      .map(x => x.slice(1, -1)))].slice(0, 60);
    const geo = [];
    const rxGeo = /geoserver|GetCapabilities|typeName|GetFeatureInfo|wms|wfs/gi;
    let m, cont = 0;
    while ((m = rxGeo.exec(js.texto)) !== null && cont < 12) {
      geo.push(js.texto.substring(Math.max(0, m.index - 60), m.index + 90).replace(/\s+/g, ' '));
      cont++;
      rxGeo.lastIndex = m.index + 200;
    }
    salida.pistas.push({ script: urlS, largo: js.texto.length, urls, rutasApi: rutas, contextoGeo: geo });
  }

  // 3) Rutas candidatas directas
  const candidatas = [
    base + '/geoserver/ows?service=WFS&version=1.0.0&request=GetCapabilities',
    base + '/config/obtener_capas',
    base + '/config/obtener_arbol',
    base + '/capas/obtener_capas',
    base + '/buscador/buscar_capa?nombre=suelos'
  ];
  salida.candidatas = [];
  for (const url of candidatas) {
    const r = await traer(url);
    salida.candidatas.push({
      url, status: r.status, tipo: r.tipo, largo: r.texto.length,
      menciones: (r.texto.match(/[\w:]*[Ss]uelo[\w]*/g) || []).slice(0, 10),
      inicio: r.texto.substring(0, 250)
    });
  }
  res.json(salida);
});

app.post('/distancias', async (req, res) => {
  const { lat, lon, comuna } = req.body || {};
  if (!lat || !lon) return res.status(400).json({ ok:false, error:'Faltan coordenadas' });
  const debug = [];
  const la = parseFloat(String(lat).replace(',','.'));
  const lo = parseFloat(String(lon).replace(',','.'));
  const SCL = { lat: -33.4372, lon: -70.6506 }; // Plaza de Armas, Santiago

  const ruta = async (aLat, aLon, bLat, bLon, etiqueta) => {
    try {
      const u = 'https://router.project-osrm.org/route/v1/driving/' + aLon + ',' + aLat + ';' + bLon + ',' + bLat + '?overview=false';
      const r = await fetch(u, { headers: { 'User-Agent': 'FarmBrokersTasacion/1.0' } });
      const j = await r.json();
      debug.push({ paso: etiqueta, status: r.status, code: j.code });
      if (j.routes && j.routes[0]) return { km: Math.round(j.routes[0].distance / 100) / 10, min: Math.round(j.routes[0].duration / 60) };
    } catch(e) { debug.push({ paso: etiqueta, error: e.message }); }
    // Respaldo: linea recta x 1.25 (factor vial tipico)
    const R = 6371, dLa = (bLat - aLat) * Math.PI/180, dLo = (bLon - aLon) * Math.PI/180;
    const h = Math.sin(dLa/2)**2 + Math.cos(aLat*Math.PI/180) * Math.cos(bLat*Math.PI/180) * Math.sin(dLo/2)**2;
    const recta = 2 * R * Math.asin(Math.sqrt(h));
    return { km: Math.round(recta * 1.25 * 10) / 10, min: null, estimado: true };
  };

  const santiago = await ruta(la, lo, SCL.lat, SCL.lon, 'ruta-santiago');

  // Centro comunal via Nominatim (geocodificador OpenStreetMap, gratis)
  let comunaDist = null, comunaNombre = null, accesoTxt = null;
  if (comuna) {
    try {
      const gu = 'https://nominatim.openstreetmap.org/search?q=' + encodeURIComponent(comuna + ', Chile') + '&format=json&limit=1';
      const gr = await fetch(gu, { headers: { 'User-Agent': 'FarmBrokersTasacion/1.0 (contacto@farmbrokers.cl)' } });
      const gj = await gr.json();
      debug.push({ paso: 'geocodificar-comuna', resultados: gj.length });
      if (gj[0]) {
        comunaNombre = comuna;
        comunaDist = await ruta(la, lo, parseFloat(gj[0].lat), parseFloat(gj[0].lon), 'ruta-comuna');
        // Acceso: nombres de las vias principales de la ruta centro comunal -> predio
        try {
          const us = 'https://router.project-osrm.org/route/v1/driving/' + gj[0].lon + ',' + gj[0].lat + ';' + lo + ',' + la + '?overview=false&steps=true';
          const rs = await fetch(us, { headers: { 'User-Agent': 'FarmBrokersTasacion/1.0' } });
          const js = await rs.json();
          if (js.routes && js.routes[0] && js.routes[0].legs && js.routes[0].legs[0]) {
            const porVia = {};
            for (const st of (js.routes[0].legs[0].steps || [])) {
              const nom = (st.name || '').trim();
              if (!nom) continue;
              porVia[nom] = (porVia[nom] || 0) + (st.distance || 0);
            }
            const vias = Object.entries(porVia).sort((x, y) => y[1] - x[1]).slice(0, 3)
              .map(e => e[0] + ' (' + (Math.round(e[1] / 100) / 10) + ' km)');
            if (vias.length) {
              accesoTxt = 'Desde el centro de ' + comuna + ', el acceso se realiza principalmente por ' + vias.join(', luego ') + '.';
              debug.push({ paso: 'acceso-vias', vias });
            }
          }
        } catch (e) { debug.push({ paso: 'acceso-error', error: e.message }); }
      }
    } catch(e) { debug.push({ paso: 'geocodificar-error', error: e.message }); }
  }

  res.json({ ok:true, santiago, comuna: comunaDist, comunaNombre, acceso: accesoTxt, debug });
});

// ──────── DESLINDES REFERENCIALES: roles vecinos CIREN + vias OpenStreetMap ────────
app.post('/deslindes', async (req, res) => {
  const { bbox, capaPredioId, rol } = req.body || {};
  if (!bbox || !Array.isArray(bbox) || bbox.length !== 4 || capaPredioId === undefined) {
    return res.status(400).json({ ok:false, error:'Faltan bbox y capaPredioId (usa primero Suelos Auto)' });
  }
  const debug = [];
  const [minx, miny, maxx, maxy] = bbox.map(Number);
  const cx = (minx + maxx) / 2, cy = (miny + maxy) / 2;
  const margen = 0.0012; // ~130 m fuera del borde
  const puntos = {
    norte:    { lon: cx, lat: maxy + margen },
    sur:      { lon: cx, lat: miny - margen },
    oriente:  { lon: maxx + margen, lat: cy },
    poniente: { lon: minx - margen, lat: cy }
  };
  const CIREN_Q = 'https://esri.ciren.cl/server/rest/services/IDEMINAGRI/PROPIEDADES_RURALES/MapServer/' + capaPredioId + '/query';
  const resultado = {};
  for (const [lado, p] of Object.entries(puntos)) {
    let texto = '';
    // 1) Rol vecino segun catastro CIREN
    try {
      const u = CIREN_Q + '?geometry=' + p.lon + ',' + p.lat + '&geometryType=esriGeometryPoint&inSR=4326' +
        '&spatialRel=esriSpatialRelIntersects&outFields=rol,desccomu&returnGeometry=false&f=json';
      const r = await fetch(u);
      const j = await r.json();
      const feat = j.features && j.features[0];
      if (feat && feat.attributes && feat.attributes.rol) {
        const rv = String(feat.attributes.rol);
        texto = (rol && rv === String(rol)) ? 'Con resto del mismo predio' : ('Con predio Rol ' + rv);
      }
      debug.push({ lado, paso:'rol-vecino', encontrado: feat ? (feat.attributes||{}).rol : null });
    } catch (e) { debug.push({ lado, paso:'rol-vecino-error', error: e.message }); }
    // 2) Via o hito geografico segun OpenStreetMap
    try {
      await sleep(1100); // limite de cortesia de Nominatim: 1 consulta/segundo
      const un = 'https://nominatim.openstreetmap.org/reverse?lat=' + p.lat + '&lon=' + p.lon + '&format=json&zoom=16&accept-language=es';
      const rn = await fetch(un, { headers: { 'User-Agent': 'FarmBrokersTasacion/1.0 (contacto@farmbrokers.cl)' } });
      const jn = await rn.json();
      const via = jn.address && (jn.address.road || jn.address.river || jn.address.hamlet || jn.address.village);
      if (via) texto = texto ? (texto + ', ' + via + ' de por medio') : ('Con ' + via);
      debug.push({ lado, paso:'osm', via: via || null });
    } catch (e) { debug.push({ lado, paso:'osm-error', error: e.message }); }
    resultado[lado] = texto || 'Sin informacion referencial disponible';
  }
  res.json({ ok:true, ...resultado, nota:'Deslindes referenciales (catastro CIREN + OpenStreetMap). Validar con titulos de dominio.', debug });
});

// ──────── DERECHOS DE AGUA (DGA - Catastro Publico de Aguas) ────────
// La DGA publica un Excel por region con los derechos concedidos (actualizacion mensual).
// Se descarga una vez, se cachea en memoria y se cruza con el predio por coordenadas UTM.
const DGA_BASE = 'https://dga.mop.gob.cl/uploads/sites/13/2026/05/';
const DGA_REGIONES = {
  'ARICA Y PARINACOTA': 'Derechos_Concedidos_XV_Region.xls',
  'TARAPACA': 'Derechos_Concedidos_I_Region.xls',
  'ANTOFAGASTA': 'Derechos_Concedidos_II_Region.xls',
  'ATACAMA': 'Derechos_Concedidos_III_Region.xls',
  'COQUIMBO': 'Derechos_Concedidos_IV_Region.xls',
  'VALPARAISO': 'Derechos_Concedidos_V_Region.xls',
  'METROPOLITANA': 'Derechos_Concedidos_XIII_Region.xls',
  'OHIGGINS': 'Derechos_Concedidos_VI_Region.xls',
  'MAULE': 'Derechos_Concedidos_VII_Region.xls',
  'BIOBIO': 'Derechos_Concedidos_VIII_Region.xls',
  'NUBLE': 'Derechos_Concedidos_XVI_Region.xls',
  'ARAUCANIA': 'Derechos_Concedidos_IX_Region.xls',
  'LOS LAGOS': 'Derechos_Concedidos_X_Region.xls',
  'LOS RIOS': 'Derechos_Concedidos_XIV_Region.xls',
  'AYSEN': 'Derechos_Concedidos_XI_Region.xls',
  'MAGALLANES': 'Derechos_Concedidos_XII_Region.xls'
};
const cacheDGA = {}; // filas por region

const archivoRegion = (region) => {
  const r = normU(region);
  const k = Object.keys(DGA_REGIONES).find(x => r.includes(x) || x.includes(r));
  return k ? { clave: k, archivo: DGA_REGIONES[k] } : null;
};

const cargarDGA = async (region, debug, fresh) => {
  const info = archivoRegion(region);
  if (!info) return { error: 'Region no reconocida: ' + region };
  if (fresh) delete cacheDGA[info.clave];
  if (cacheDGA[info.clave]) { debug.push({ paso:'dga-cache', region: info.clave, filas: cacheDGA[info.clave].filas.length }); return { ...cacheDGA[info.clave], region: info.clave }; }
  try {
    const candidatosURL = [
      DGA_BASE + info.archivo,
      'https://dga.mop.gob.cl/DGADocumentos/' + info.archivo,
      'http://www.dga.cl/DGADocumentos/' + info.archivo,
      DGA_BASE + info.archivo.replace('.xls', '-1.xls'),
      'https://dga.mop.gob.cl/uploads/sites/13/2025/01/' + info.archivo.replace('.xls', '-1.xls')
    ];
    let buf = null, urlOk = null;
    for (const url of candidatosURL) {
      try {
        const r = await fetch(url, { headers: { 'User-Agent': 'FarmBrokersTasacion/1.0' } });
        if (r.ok) { buf = Buffer.from(await r.arrayBuffer()); urlOk = url; break; }
      } catch (e) {}
    }
    if (!buf) return { error: 'No se pudo descargar el Excel DGA desde ninguna de las rutas conocidas' };
    debug.push({ paso:'dga-url', url: urlOk });
    const wb = XLSX.read(buf, { type: 'buffer' });
    const hoja = wb.SheetNames[0];
    // Los Excel de la DGA traen filas de titulo antes de los encabezados:
    // se busca la fila que realmente contiene los nombres de las columnas.
    const aoa = XLSX.utils.sheet_to_json(wb.Sheets[hoja], { header: 1, defval: '', blankrows: false });
    const CLAVES = /COMUNA|CAUDAL|NOMBRE|SOLICITANTE|UTM|REGION|PROVINCIA|NATURALEZA|FUENTE|EJERCICIO|RESOLUCION/i;
    let idx = 0, mejor = -1;
    for (let i = 0; i < Math.min(aoa.length, 20); i++) {
      const puntos = (aoa[i] || []).filter(cell => CLAVES.test(String(cell))).length;
      if (puntos > mejor) { mejor = puntos; idx = i; }
    }
    const fila1 = aoa[idx] || [], fila2 = aoa[idx + 1] || [];
    // Encabezados en dos lineas (celdas combinadas): se unen ambas
    const dosLineas = (fila2.filter(x => String(x).trim()).length > fila1.length * 0.4) &&
                      (fila2.filter(x => CLAVES.test(String(x))).length > 0);
    const usados = {};
    const headers = fila1.map((h, j) => {
      let n = String(h || '').trim();
      if (dosLineas && String(fila2[j] || '').trim()) n = (n + ' ' + String(fila2[j]).trim()).trim();
      n = n || ('COL_' + j);
      // El Excel DGA repite nombres (ej. "Datum" para captacion y restitucion):
      // se renombra el duplicado para que no pise al primero
      if (usados[n]) { usados[n]++; n = n + '_' + usados[n]; } else { usados[n] = 1; }
      return n;
    });
    const inicio = idx + (dosLineas ? 2 : 1);
    const filas = aoa.slice(inicio)
      .filter(row => (row || []).some(x => String(x).trim()))
      .map(row => { const o = {}; headers.forEach((h, j) => { o[h] = row[j] !== undefined ? row[j] : ''; }); return o; });
    const paquete = { filas, headers, filaEncabezado: idx, dosLineas, muestraCruda: aoa.slice(0, Math.min(idx + 3, 8)) };
    cacheDGA[info.clave] = paquete;
    debug.push({ paso:'dga-descarga', region: info.clave, archivo: info.archivo, hoja, filaEncabezadoDetectada: idx, dosLineas, filas: filas.length });
    return { ...paquete, region: info.clave };
  } catch (e) { return { error: 'Error leyendo Excel DGA: ' + e.message }; }
};

// Diagnostico: muestra los nombres reales de columnas del Excel de la DGA
app.get('/diag-dga', async (req, res) => {
  const region = req.query.region || 'ohiggins';
  const debug = [];
  const { filas, error, headers, muestraCruda } = await cargarDGA(region, debug, req.query.fresh);
  if (error) return res.json({ ok:false, error, debug });
  res.json({
    ok: true, region, totalFilas: filas.length, encabezadosDetectados: headers, primerasFilasCrudas: muestraCruda,
    columnas: Object.keys(filas[0] || {}),
    ejemplo1: filas[0] || null,
    ejemplo2: filas[1] || null,
    debug
  });
});


// Busqueda de derechos: por comuna, por titular y por punto de captacion dentro del predio
const manejadorDerechos = async (req, res) => {
  const { region, comuna, titular, bbox } = Object.keys(req.body || {}).length ? req.body : (req.query || {});
  if (!region) return res.status(400).json({ ok:false, error:'Falta la region' });
  const debug = [];
  const { filas, error } = await cargarDGA(region, debug, (req.query||{}).fresh);
  if (error) return res.json({ ok:false, error, debug });
  if (!filas.length) return res.json({ ok:false, error:'El Excel de la DGA vino vacio', debug });

  const cols = Object.keys(filas[0]);
  const col = (rx) => cols.find(k => rx.test(normU(k)));
  const C = {
    comuna:   col(/COMUNA/),
    titular:  col(/NOMBRE.*SOLICITANTE|TITULAR|SOLICITANTE|PROPIETARIO|NOMBRE/),
    caudal:   col(/CAUDAL.*ANUAL.*PROMEDIO/) || col(/CAUDAL/),
    unidad:   col(/UNIDAD.*CAUDAL|UNIDAD/),
    tipoDer:  col(/TIPO.*DERECHO/),
    natur:    col(/NATURALEZA.*AGUA|NATURALEZA/),
    fuente:   col(/FUENTE|CAUCE/),
    ejercicio:col(/EJERCICIO/),
    utmNorte: col(/UTM.*NORTE.*CAPTACION/) || col(/UTM.*NORTE/) || col(/NORTE/),
    utmEste:  col(/UTM.*ESTE.*CAPTACION/) || col(/UTM.*ESTE/) || col(/ESTE/),
    huso:     col(/HUSO/) || col(/DATUM/),
    fecha:    col(/FECHA.*RESOL/) || col(/FECHA/),
    nroRes:   col(/N.*RESOL|RESOLUCION|CODIGO.*EXPEDIENTE/)
  };
  debug.push({ paso:'dga-columnas', version:'v40', detectadas: C, totalColumnas: cols.length, primeros10Encabezados: cols.slice(0, 10) });

  const objComuna = normU(comuna || '');
  const objTitular = normU(titular || '');
  let candidatas = filas;
  if (objComuna && C.comuna) candidatas = candidatas.filter(f => normU(f[C.comuna]).includes(objComuna));
  debug.push({ paso:'dga-filtro-comuna', comuna: objComuna, resultado: candidatas.length });

  const num = v => parseFloat(String(v).replace(/\./g, '').replace(',', '.')) || 0;
  const mapear = (f, motivo) => {
    const g = (k) => (k && f[k] !== undefined && f[k] !== null) ? String(f[k]).replace(/\s+/g, ' ').trim() : '';
    const natur = g(C.natur), clas = g(C.clasFuente);
    return {
      titular: g(C.titular),
      tipo: [natur, clas].filter(Boolean).join(' - ') || g(C.tipoDer),
      naturaleza: natur,
      fuente: g(C.fuente),
      uso: g(C.uso),
      caudal: g(C.caudal),
      unidad: g(C.unidad),
      acciones: g(C.accCauce) || g(C.accFuente),
      ejercicio: g(C.ejercicio),
      profundidad: g(C.profundidad),
      resolucion: g(C.nroRes),
      fecha: g(C.fecha),
      cbr: g(C.cbr),
      fojas: g(C.fojas),
      nroCBR: g(C.nroCBR),
      anioCBR: g(C.anioCBR),
      comuna: g(C.comuna),
      motivo
    };
  };

  // Conversion UTM -> lat/lon respetando el Datum del registro.
  // Critico: un punto PSAD56 leido como WGS84 se desvia ~200 m y caeria fuera del predio.
  const WGS84 = '+proj=longlat +datum=WGS84 +no_defs';
  const defUTM = (huso, datumTxt) => {
    const d = normU(datumTxt || '');
    const base = '+proj=utm +zone=' + huso + ' +south +units=m +no_defs ';
    if (d.includes('PSAD')) return base + '+ellps=intl +towgs84=-302,272,-360,0,0,0,0';
    if (d.includes('SAD69') || d.includes('SAD 69')) return base + '+ellps=GRS67 +towgs84=-59,-11,-52,0,0,0,0';
    return base + '+datum=WGS84';
  };
  const encontrados = [];
  if (bbox) {
    const bb = (typeof bbox === 'string' ? JSON.parse(bbox) : bbox).map(Number);
    const zona = turf.buffer(turf.bboxPolygon(bb), 0.3, { units: 'kilometers' }); // margen 300 m
    let convertidos = 0, sinCoords = 0;
    const datums = {};
    for (const f of candidatas) {
      const N = C.utmNorte ? num(f[C.utmNorte]) : 0, E = C.utmEste ? num(f[C.utmEste]) : 0;
      if (!N || !E) { sinCoords++; continue; }
      const husoTxt = C.huso ? String(f[C.huso]) : '19';
      const huso = /18/.test(husoTxt) ? 18 : 19;
      const dTxt = C.datum ? String(f[C.datum]).trim() : '';
      datums[dTxt || '(vacio)'] = (datums[dTxt || '(vacio)'] || 0) + 1;
      let lat = null, lon = null;
      try { const p = proj4(defUTM(huso, dTxt), WGS84, [E, N]); lon = p[0]; lat = p[1]; convertidos++; } catch (e) { continue; }
      if (lat === null || !isFinite(lat) || !isFinite(lon)) continue;
      if (lat > 0 || lat < -60 || lon > -60 || lon < -80) continue; // coordenada fuera de Chile
      try {
        if (turf.booleanPointInPolygon(turf.point([lon, lat]), zona)) {
          encontrados.push({ ...mapear(f, 'Punto de captacion en el predio o a menos de 300 m'), lat: Math.round(lat*1e6)/1e6, lon: Math.round(lon*1e6)/1e6 });
        }
      } catch (e) {}
    }
    debug.push({ paso:'dga-por-coordenadas', convertidos, sinCoordenadas: sinCoords, datums, encontrados: encontrados.length });
  }
  // 2) Por titular
  if (objTitular && C.titular) {
    const porTit = candidatas.filter(f => normU(f[C.titular]).includes(objTitular))
      .filter(f => !encontrados.some(e => e.resolucion && e.resolucion === (C.nroRes ? String(f[C.nroRes]).trim() : '')))
      .slice(0, 40).map(f => mapear(f, 'Coincide con el titular'));
    encontrados.push(...porTit);
    debug.push({ paso:'dga-por-titular', titular: objTitular, encontrados: porTit.length });
  }

  res.json({
    ok: true,
    derechos: encontrados.slice(0, 60),
    totalComuna: candidatas.length,
    nota: 'Fuente: DGA - Catastro Publico de Aguas (actualizacion mensual). Los datos NO acreditan vigencia del dominio: validar con el Registro de Propiedad de Aguas del CBR.',
    debug
  });
};
app.post('/derechos-agua', manejadorDerechos);
app.get('/derechos-agua', manejadorDerechos); // prueba por link: /derechos-agua?region=ohiggins&comuna=quinta de tilcoco

// ──────── PROXY DE IMAGENES SIT RURAL (para dibujar la capa fruticola en el plano) ────────
app.get('/img-sitrural', async (req, res) => {
  try {
    const u = String(req.query.u || '');
    if (!u.startsWith('https://visor.sitrural.cl/geoserver/')) return res.status(400).send('URL no permitida');
    const r = await fetch(u, { headers: { 'User-Agent': 'FarmBrokersTasacion/1.0' } });
    if (!r.ok) return res.status(502).send('Error del geoservidor');
    res.set('Content-Type', r.headers.get('content-type') || 'image/png');
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) { res.status(500).send(e.message); }
});

// ──────── IMAGEN SATELITAL (Google Static Maps) ────────
// La clave de Google vive solo en el servidor (variable GOOGLE_MAPS_KEY en Railway); nunca llega al navegador.
app.get('/mapa-satelital', async (req, res) => {
  const KEY = process.env.GOOGLE_MAPS_KEY;
  if (!KEY) return res.status(404).json({ error: 'sin-clave', mensaje: 'La imagen de Google no está configurada (falta GOOGLE_MAPS_KEY en Railway). Se usa la imagen gratuita de Esri.' });
  const lat = Number(req.query.lat), lon = Number(req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return res.status(400).json({ error: 'Coordenadas no válidas.' });
  const zoom = Math.min(20, Math.max(10, Number(req.query.zoom) || 15));
  const p = `${lat.toFixed(6)},${lon.toFixed(6)}`;
  const url = `https://maps.googleapis.com/maps/api/staticmap?center=${p}&zoom=${zoom}&size=800x500&maptype=satellite&markers=color:red%7C${p}&key=${encodeURIComponent(KEY)}`;
  try {
    const r = await fetch(url);
    const tipo = r.headers.get('content-type') || '';
    if (!r.ok || !/^image\//.test(tipo)) {
      const txt = (await r.text().catch(() => '')).slice(0, 300);
      console.warn('[mapa-satelital] Google respondió', r.status, txt);
      return res.status(502).json({ error: 'Google Maps no entregó la imagen (revisa la clave y que la "Maps Static API" esté habilitada). Se usa la imagen de Esri.' });
    }
    res.set('Content-Type', tipo);
    res.set('Cache-Control', 'private, max-age=3600');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) { res.status(502).json({ error: 'No se pudo conectar con Google Maps: ' + e.message }); }
});

// ──────── ESCASEZ HIDRICA: decretos vigentes segun pagina oficial DGA ────────
const cacheEscasez = { t: 0, decretos: null };
// ── Catastro minero (Sernageomin) ─────────────────────────────────────────────
// Concesiones mineras CONSTITUIDAS o EN TRAMITE que tocan el poligono del predio.
// Fuente oficial: Sernageomin, Departamento de Propiedad Minera — servicio
// "Propiedad Minera Nacional – Chile (WGS84)", capa WGS84_Concesion.
// La ubicacion de las concesiones es referencial (Sernageomin las reproyecta desde PSAD56/SAD69).
const SNGM_CONCESIONES = 'https://arcgisawa.sernageomin.cl/server/rest/services/VIEW_WGS84/FeatureServer/2/query';
const anilloCerrado = r => { const a = r.slice(); const f = a[0], l = a[a.length - 1]; if (f[0] !== l[0] || f[1] !== l[1]) a.push(f); return a; };
const anillosDe = g => !g ? [] : g.type === 'Polygon' ? g.coordinates : g.type === 'MultiPolygon' ? g.coordinates.flat() : g.type === 'Feature' ? anillosDe(g.geometry) : [];
app.post('/catastro-minero', async (req, res) => {
  const geos = (req.body && Array.isArray(req.body.geos)) ? req.body.geos.filter(Boolean) : [];
  if (!geos.length) return res.status(400).json({ ok: false, error: 'Falta el poligono del predio' });
  try {
    // Poligono del predio (union de todos los roles) para medir la superficie afectada
    const polis = geos.map(g => (g.type === 'Feature' ? g.geometry : g)).filter(g => g && (g.type === 'Polygon' || g.type === 'MultiPolygon')).map(g => turf.feature(g));
    if (!polis.length) return res.status(400).json({ ok: false, error: 'Geometria del predio no valida' });
    let predio = polis[0];
    for (let i = 1; i < polis.length; i++) { try { predio = turf.union(turf.featureCollection([predio, polis[i]])) || predio; } catch (e) {} }
    const haPredio = turf.area(predio) / 10000;
    // Consulta a Sernageomin con el poligono real del predio
    const rings = anillosDe(predio.geometry).map(anilloCerrado);
    const esri = JSON.stringify({ rings, spatialReference: { wkid: 4326 } });
    const campos = 'NUMERO_ROL,DV_ROL,NOMBRE,HECTAREAS,TIPO_CONCESION,SITUACION_CONCESION,TITULAR_NOMBRE,FECHA_VENCIMIENTO,COMUNA,ID_CONCESION';
    const cuerpo = new URLSearchParams({ f: 'geojson', where: "SITUACION_CONCESION IN ('CONSTITUIDA','EN TRAMITE')", geometry: esri,
      geometryType: 'esriGeometryPolygon', inSR: '4326', outSR: '4326', spatialRel: 'esriSpatialRelIntersects', outFields: campos, returnGeometry: 'true' });
    const r = await fetch(SNGM_CONCESIONES, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: cuerpo.toString(), signal: AbortSignal.timeout(30000) });
    const txt = await r.text();
    let gj; try { gj = JSON.parse(txt); } catch (e) { return res.json({ ok: false, mensaje: 'Sernageomin no respondio con datos (respuesta ' + r.status + '). Intenta de nuevo en unos minutos.' }); }
    if (gj.error) return res.json({ ok: false, mensaje: 'Sernageomin respondio con un error: ' + (gj.error.message || 'desconocido') });
    const vistos = new Set(); const lista = []; const tramos = [];
    for (const f of (gj.features || [])) {
      const a = f.properties || {};
      const id = a.ID_CONCESION || (a.NUMERO_ROL + '-' + a.DV_ROL);
      if (vistos.has(id)) continue; vistos.add(id);
      let haSobre = 0;
      try { const inter = turf.intersect(turf.featureCollection([predio, turf.feature(f.geometry)])); if (inter) { haSobre = turf.area(inter) / 10000; tramos.push(inter); } } catch (e) {}
      if (haSobre < 0.01) continue; // solo roza el borde: no afecta el predio
      lista.push({ rol: String(a.NUMERO_ROL || '') + (a.DV_ROL ? '-' + a.DV_ROL : ''), nombre: a.NOMBRE || '', tipo: a.TIPO_CONCESION || '',
        situacion: a.SITUACION_CONCESION || '', titular: a.TITULAR_NOMBRE || '', vence: a.FECHA_VENCIMIENTO || '', haConcesion: a.HECTAREAS || null,
        haSobrePredio: Math.round(haSobre * 100) / 100, pctPredio: haPredio ? Math.round(haSobre / haPredio * 1000) / 10 : null });
    }
    // Superficie del predio cubierta por al menos una concesion (sin contar dos veces las superpuestas)
    let haAfectadas = 0;
    if (tramos.length) { try { let u = tramos[0]; for (let i = 1; i < tramos.length; i++) u = turf.union(turf.featureCollection([u, tramos[i]])) || u; haAfectadas = turf.area(u) / 10000; } catch (e) { haAfectadas = Math.min(haPredio, lista.reduce((s, c) => s + c.haSobrePredio, 0)); } }
    lista.sort((x, y) => y.haSobrePredio - x.haSobrePredio);
    res.json({ ok: true, concesiones: lista, haPredio: Math.round(haPredio * 100) / 100, haAfectadas: Math.round(haAfectadas * 100) / 100,
      pctAfectado: haPredio ? Math.round(haAfectadas / haPredio * 1000) / 10 : 0,
      consultado: new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' }),
      fuente: 'Sernageomin, Departamento de Propiedad Minera — Catastro de Concesiones Mineras (servicio Propiedad Minera Nacional WGS84). Ubicacion referencial.' });
  } catch (err) {
    console.error('Error /catastro-minero:', err.message);
    res.json({ ok: false, mensaje: 'No se pudo consultar el catastro minero de Sernageomin: ' + err.message });
  }
});

app.get('/escasez', async (req, res) => {
  const { comuna = '', provincia = '', region = '' } = req.query || {};
  try {
    if (!cacheEscasez.decretos || (Date.now() - cacheEscasez.t) > 12 * 3600 * 1000) {
      const r = await fetch('https://dga.mop.gob.cl/derechos-de-agua/proteccion-de-las-fuentes/decretos-de-escasez-2/', { headers: { 'User-Agent': 'FarmBrokersTasacion/1.0' } });
      const html = await r.text();
      const texto = html.replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ');
      // Cada decreto es una oracion "Decreto MOP N°... caducidad DD-MM-AAAA"
      const trozos = texto.split(/(?=Decreto MOP)/g).filter(t => /caducidad/i.test(t)).map(t => t.substring(0, 400).trim());
      cacheEscasez.decretos = trozos; cacheEscasez.t = Date.now();
    }
    const hoy = new Date();
    const vigente = (t) => {
      const m = t.match(/caducidad\s+(\d{2})-(\d{2})-(\d{4})/i);
      if (!m) return false;
      return new Date(+m[3], +m[2] - 1, +m[1]) >= hoy;
    };
    const objetivos = [comuna, provincia, region].map(x => normU(x)).filter(x => x.length > 3);
    const coincidencias = cacheEscasez.decretos.filter(t => {
      if (!vigente(t)) return false;
      const tn = normU(t);
      return objetivos.some(o => tn.includes(o));
    });
    res.json({ ok: true, enEscasez: coincidencias.length > 0, decretos: coincidencias.slice(0, 3),
      totalVigentesPais: cacheEscasez.decretos.filter(vigente).length,
      nota: 'Fuente: DGA (pagina oficial de decretos de escasez). Verificacion referencial por nombre de comuna/provincia/region.' });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});

app.listen(PORT, () => {
  console.log(`Servidor Farm Brokers corriendo en puerto ${PORT}`);
});
