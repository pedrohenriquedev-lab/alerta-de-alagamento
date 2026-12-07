
"use strict";

const express = require("express");
const cors = require("cors");
const dns = require("node:dns");
const fs = require("node:fs");
const path = require("node:path");
const { createClient } = require("@supabase/supabase-js");

// Carrega .env localmente quando existir. No Render, as variáveis vêm do painel.
const arquivoEnv = path.join(__dirname, ".env");
if (typeof process.loadEnvFile === "function" && fs.existsSync(arquivoEnv)) {
  process.loadEnvFile(arquivoEnv);
}

dns.setDefaultResultOrder("ipv4first");

const app = express();
const PORT = process.env.PORT || 3000;

// ==========================================
// SUPABASE
// ==========================================

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY =
  process.env.SUPABASE_SECRET_KEY ||
  process.env.SUPABASE_ANON_KEY;

const supabase =
  SUPABASE_URL && SUPABASE_SECRET_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SECRET_KEY)
    : null;

if (!supabase) {
  console.error(
    "Supabase não configurado. Defina SUPABASE_URL e SUPABASE_SECRET_KEY (ou SUPABASE_ANON_KEY) no ambiente do serviço."
  );
}

app.use(cors());
app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public")));

// ==========================================
// CACHE EM MEMÓRIA
// ==========================================

const cache = new Map();

function obterCache(chave) {
  const item = cache.get(chave);

  if (!item) return null;

  if (Date.now() > item.expiraEm) {
    cache.delete(chave);
    return null;
  }

  return item.valor;
}

function salvarCache(chave, valor, duracaoMs) {
  if (cache.size > 500) {
    const primeiraChave = cache.keys().next().value;
    cache.delete(primeiraChave);
  }

  cache.set(chave, {
    valor,
    expiraEm: Date.now() + duracaoMs
  });
}

const CACHE_CLIMA = 15 * 60 * 1000;
const CACHE_GEOCODIFICACAO = 24 * 60 * 60 * 1000;
const CACHE_CLIMA_ANTIGO = 12 * 60 * 60 * 1000;
const cacheClimaAntigo = new Map();
const consultasClimaEmAndamento = new Map();
let openMeteoBloqueadoAte = 0;

// ==========================================
// CONTROLE DE CONSULTAS AO NOMINATIM
// ==========================================

let filaNominatim = Promise.resolve();
let ultimaConsultaNominatim = 0;

function aguardar(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function consultarNominatim(url) {
  const tarefa = filaNominatim.then(async () => {
    const tempoDecorrido = Date.now() - ultimaConsultaNominatim;
    const espera = Math.max(0, 1100 - tempoDecorrido);

    if (espera > 0) {
      await aguardar(espera);
    }

    ultimaConsultaNominatim = Date.now();

    return requisicao(url, {
      headers: {
        "User-Agent": "AlertaDeAlagamento/1.0 (projeto educacional)",
        "Accept-Language": "pt-BR"
      }
    });
  });

  filaNominatim = tarefa.catch(() => {});
  return tarefa;
}

// ==========================================
// REQUISIÇÕES EXTERNAS COM NOVAS TENTATIVAS
// ==========================================

async function requisicao(url, opcoes = {}) {
  const tentativas = 3;
  let ultimoErro;

  for (let tentativa = 1; tentativa <= tentativas; tentativa++) {
    try {
      const resposta = await fetch(url, {
        ...opcoes,
        signal: AbortSignal.timeout(15000)
      });

      if (!resposta.ok) {
        if (
          resposta.status === 429 ||
          resposta.status === 502 ||
          resposta.status === 503 ||
          resposta.status === 504
        ) {
          const erroExterno = new Error(
            resposta.status === 429
              ? "O serviço recebeu muitas consultas. Aguarde um pouco e tente novamente."
              : "O serviço externo está temporariamente indisponível."
          );
          erroExterno.statusCode = resposta.status;
          throw erroExterno;
        }

        throw new Error(
          `O serviço externo respondeu com erro ${resposta.status}.`
        );
      }

      const dados = await resposta.json();

      // Algumas APIs retornam HTTP 200 mesmo quando estão sobrecarregadas.
      if (dados.error === true) {
        const motivo = String(dados.reason || "").toLowerCase();

        if (
          motivo.includes("overloaded") ||
          motivo.includes("temporarily unavailable")
        ) {
          throw new Error(
            "O serviço meteorológico está sobrecarregado."
          );
        }

        throw new Error(
          dados.reason || "O serviço externo retornou um erro."
        );
      }

      return dados;

    } catch (erro) {
      ultimoErro = erro;

      const mensagem = String(erro.message || "").toLowerCase();

      const erroTemporario =
        erro.name === "TimeoutError" ||
        erro.name === "AbortError" ||
        mensagem.includes("fetch failed") ||
        mensagem.includes("overloaded") ||
        mensagem.includes("sobrecarregado") ||
        mensagem.includes("temporariamente indisponível");

      if (!erroTemporario || tentativa === tentativas) {
        break;
      }

      const intervalo = tentativa * 1500;

      console.log(
        `Tentativa ${tentativa} falhou. Nova tentativa em ${intervalo}ms.`
      );

      await aguardar(intervalo);
    }
  }

  const mensagem = String(ultimoErro?.message || "");

  if (
    ultimoErro?.name === "TimeoutError" ||
    ultimoErro?.name === "AbortError"
  ) {
    throw new Error(
      "O serviço externo demorou para responder. Tente novamente."
    );
  }

  if (ultimoErro?.statusCode === 429) {
    const erroLimite = new Error(
      "O serviço recebeu muitas consultas. Aguarde um pouco e tente novamente."
    );
    erroLimite.statusCode = 429;
    throw erroLimite;
  }

  if (
    ultimoErro?.statusCode === 502 ||
    ultimoErro?.statusCode === 503 ||
    ultimoErro?.statusCode === 504
  ) {
    const erroIndisponivel = new Error(
      "O serviço meteorológico está temporariamente indisponível. Tente novamente em alguns minutos."
    );
    erroIndisponivel.statusCode = ultimoErro.statusCode;
    throw erroIndisponivel;
  }

  if (mensagem.toLowerCase().includes("muitas consultas")) {
    throw new Error(
      "O serviço recebeu muitas consultas. Aguarde um pouco e tente novamente."
    );
  }

  if (
    mensagem.toLowerCase().includes("overloaded") ||
    mensagem.toLowerCase().includes("sobrecarregado")
  ) {
    throw new Error(
      "O serviço meteorológico está sobrecarregado. Tente novamente em alguns minutos."
    );
  }

  if (mensagem.toLowerCase().includes("temporariamente indisponível")) {
    throw new Error(mensagem);
  }

  if (mensagem.toLowerCase().includes("fetch failed")) {
    throw new Error(
      "Não foi possível conectar ao serviço externo."
    );
  }

  throw ultimoErro || new Error(
    "Não foi possível concluir a consulta externa."
  );
}

// ==========================================
// VALIDAÇÃO E TRATAMENTO DE ERROS
// ==========================================

function validarCoordenadas(latitude, longitude) {
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

function mensagemErro(erro) {
  console.error("Erro no servidor:", erro);
  return erro.message || "Não foi possível concluir a consulta.";
}

function enviarErro(res, erro, statusPadrao = 502) {
  console.error("Erro:", erro);

  const mensagem = erro.message || "Não foi possível concluir a consulta.";

  if (erro.statusCode === 429) {
    return res.status(429).json({ erro: mensagem });
  }

  if (
    mensagem.includes("temporariamente indisponível") ||
    mensagem.includes("sobrecarregado")
  ) {
    return res.status(503).json({ erro: mensagem });
  }

  if (mensagem.includes("demorou para responder")) {
    return res.status(504).json({ erro: mensagem });
  }

  return res.status(statusPadrao).json({ erro: mensagem });
}

// ==========================================
// CONSULTA DE CIDADES
// ==========================================

async function buscarLocal(cidade) {
  const chave = `cidade:${cidade.toLowerCase()}`;
  const armazenado = obterCache(chave);

  if (armazenado) return armazenado;

  const url =
    "https://geocoding-api.open-meteo.com/v1/search" +
    `?name=${encodeURIComponent(cidade)}` +
    "&count=10&language=pt&format=json";

  let local;

  try {
    const dados = await requisicao(url);

    if (!dados.results || dados.results.length === 0) {
      throw new Error("Cidade não encontrada.");
    }

    local = dados.results[0];
  } catch (erro) {
    if (erro.message === "Cidade não encontrada.") {
      throw erro;
    }

    // Alternativa quando a API de geocodificação do Open-Meteo limita consultas.
    console.warn("Geocodificação Open-Meteo indisponível; usando Nominatim:", erro.message);

    const urlAlternativa =
      "https://nominatim.openstreetmap.org/search" +
      `?q=${encodeURIComponent(cidade)}` +
      "&format=jsonv2&limit=1&addressdetails=1";

    const resultados = await consultarNominatim(urlAlternativa);

    if (!Array.isArray(resultados) || resultados.length === 0) {
      throw new Error("Cidade não encontrada nos serviços de localização.");
    }

    const resultado = resultados[0];
    const endereco = resultado.address || {};

    local = {
      name:
        endereco.city ||
        endereco.town ||
        endereco.municipality ||
        endereco.village ||
        cidade,
      admin1: endereco.state || "",
      country: endereco.country || "",
      latitude: Number(resultado.lat),
      longitude: Number(resultado.lon)
    };
  }

  salvarCache(chave, local, CACHE_GEOCODIFICACAO);

  return local;
}

// ==========================================
// CONSULTA METEOROLÓGICA
// ==========================================

function montarUrlClima(latitude, longitude) {
  return (
    "https://api.open-meteo.com/v1/forecast" +
    `?latitude=${latitude}` +
    `&longitude=${longitude}` +
    "&current=temperature_2m,relative_humidity_2m," +
    "precipitation,rain,showers,wind_speed_10m" +
    "&timezone=auto"
  );
}

function formatarClima(atual) {
  return {
    temperatura: atual.temperature_2m ?? null,
    umidade: atual.relative_humidity_2m ?? null,
    vento: atual.wind_speed_10m ?? null,
    precipitacao: atual.precipitation ?? null,
    chuva: atual.rain ?? null,
    pancadas: atual.showers ?? null
  };
}

async function consultarClimaCompleto(latitude, longitude) {
  const chave = `clima-completo:${latitude.toFixed(3)}:${longitude.toFixed(3)}`;
  const armazenado = obterCache(chave);

  if (armazenado) return armazenado;

  // Evita que várias requisições simultâneas consultem os provedores repetidamente.
  if (consultasClimaEmAndamento.has(chave)) {
    return consultasClimaEmAndamento.get(chave);
  }

  const consulta = (async () => {
    const antigo = cacheClimaAntigo.get(chave)?.valor;
    let erroOpenMeteo = null;

    // Open-Meteo é o provedor principal. Após um 429, respeitamos uma pausa
    // para não insistir em chamadas que já sabemos que serão recusadas.
    if (Date.now() >= openMeteoBloqueadoAte) {
      try {
        const dados = await requisicao(montarUrlClima(latitude, longitude));

        if (!dados.current) {
          throw new Error("Dados meteorológicos indisponíveis.");
        }

        const resultado = {
          horario: dados.current.time || new Date().toISOString(),
          timezone: dados.timezone || "auto",
          clima: formatarClima(dados.current),
          fonte: "Open-Meteo",
          desatualizado: false
        };

        salvarCache(chave, resultado, CACHE_CLIMA);
        cacheClimaAntigo.set(chave, {
          valor: resultado,
          expiraEm: Date.now() + CACHE_CLIMA_ANTIGO
        });

        return resultado;
      } catch (erro) {
        erroOpenMeteo = erro;

        if (erro.statusCode === 429) {
          openMeteoBloqueadoAte = Date.now() + 20 * 60 * 1000;
          console.warn("Open-Meteo limitou as consultas. Ativando provedor meteorológico alternativo por 20 minutos.");
        } else {
          console.warn("Open-Meteo indisponível; tentando provedor alternativo:", erro.message);
        }
      }
    }

    // Provedor alternativo gratuito, sem chave, para manter a consulta disponível.
    try {
      const urlAlternativa =
        "https://api.met.no/weatherapi/locationforecast/2.0/compact" +
        `?lat=${latitude}&lon=${longitude}`;

      const previsao = await requisicao(urlAlternativa, {
        headers: {
          "User-Agent": "AlertaDeAlagamento/1.0 (https://github.com/pedrohenriquedev-lab/alerta-de-alagamento)",
          "Accept": "application/json"
        }
      });

      const instante = previsao.properties?.timeseries?.[0];

      if (!instante?.data?.instant?.details) {
        throw new Error("O provedor alternativo não retornou dados meteorológicos.");
      }

      const detalhes = instante.data.instant.details;
      const chuva =
        instante.data.next_1_hours?.details?.precipitation_amount ??
        instante.data.next_6_hours?.details?.precipitation_amount ??
        null;

      const resultado = {
        horario: instante.time || new Date().toISOString(),
        timezone: "UTC",
        clima: {
          temperatura: detalhes.air_temperature ?? null,
          umidade: detalhes.relative_humidity ?? null,
          vento: detalhes.wind_speed ?? null,
          precipitacao: chuva,
          chuva,
          pancadas: null
        },
        fonte: "MET Norway",
        desatualizado: false
      };

      salvarCache(chave, resultado, CACHE_CLIMA);
      cacheClimaAntigo.set(chave, {
        valor: resultado,
        expiraEm: Date.now() + CACHE_CLIMA_ANTIGO
      });

      return resultado;
    } catch (erroAlternativo) {
      console.error("Falha no provedor meteorológico alternativo:", erroAlternativo.message);

      if (antigo && Date.now() < (cacheClimaAntigo.get(chave)?.expiraEm || 0)) {
        console.warn("Usando o último dado meteorológico válido em cache.");
        return { ...antigo, desatualizado: true };
      }

      if (erroOpenMeteo) throw erroOpenMeteo;
      throw erroAlternativo;
    }
  })();

  consultasClimaEmAndamento.set(chave, consulta);

  try {
    return await consulta;
  } finally {
    consultasClimaEmAndamento.delete(chave);
  }
}

async function consultarClima(latitude, longitude) {
  const resultado = await consultarClimaCompleto(latitude, longitude);
  return resultado.clima;
}

// ==========================================
// ROTA DE SAÚDE
// ==========================================

app.get("/api/health", async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({
        status: "degradado",
        projeto: "Alerta de Alagamento",
        banco: "não configurado",
        variaveisAusentes: [
          ...(!SUPABASE_URL ? ["SUPABASE_URL"] : []),
          ...(!SUPABASE_SECRET_KEY ? ["SUPABASE_SECRET_KEY ou SUPABASE_ANON_KEY"] : [])
        ]
      });
    }

    const { error } = await supabase
      .from("occurrences")
      .select("id")
      .limit(1);

    if (error) {
      console.error("Diagnóstico Supabase:", {
        code: error.code,
        message: error.message,
        details: error.details,
        hint: error.hint
      });

      return res.status(503).json({
        status: "degradado",
        projeto: "Alerta de Alagamento",
        banco: "erro",
        codigo: error.code || null,
        erro: error.message || "Falha ao consultar a tabela occurrences."
      });
    }

    return res.json({
      status: "online",
      projeto: "Alerta de Alagamento",
      banco: "conectado"
    });
  } catch (erro) {
    console.error("Falha no diagnóstico Supabase:", erro);
    return res.status(503).json({
      status: "degradado",
      projeto: "Alerta de Alagamento",
      banco: "erro",
      erro: erro.message || "Falha de conexão com Supabase."
    });
  }
});

// ==========================================
// CLIMA POR CIDADE
// ==========================================

app.get("/weather/:cidade", async (req, res) => {
  try {
    const cidade = String(req.params.cidade || "").trim();

    if (!cidade) {
      return res.status(400).json({
        erro: "Informe uma cidade."
      });
    }

    const local = await buscarLocal(cidade);

    const clima = await consultarClima(
      Number(local.latitude),
      Number(local.longitude)
    );

    res.set("Cache-Control", "public, max-age=300, stale-while-revalidate=900");

    res.json({
      cidade: local.name,
      estado: local.admin1 || "",
      pais: local.country || "",
      latitude: Number(local.latitude),
      longitude: Number(local.longitude),
      clima
    });

  } catch (erro) {
    const status =
      erro.message === "Cidade não encontrada." ? 404 : 502;

    enviarErro(res, erro, status);
  }
});

// ==========================================
// CLIMA POR COORDENADAS
// ==========================================

app.get("/weather-location", async (req, res) => {
  try {
    const latitude = Number(req.query.latitude);
    const longitude = Number(req.query.longitude);

    if (!validarCoordenadas(latitude, longitude)) {
      return res.status(400).json({
        erro: "Latitude e longitude inválidas."
      });
    }

    const dados = await consultarClimaCompleto(latitude, longitude);

    res.set("Cache-Control", "public, max-age=300, stale-while-revalidate=900");

    res.json({
      latitude,
      longitude,
      horario: dados.horario,
      timezone: dados.timezone,
      clima: dados.clima,
      fonte: dados.fonte,
      desatualizado: dados.desatualizado
    });

  } catch (erro) {
    enviarErro(res, erro);
  }
});

// ==========================================
// GPS: COORDENADAS PARA CIDADE E BAIRRO
// ==========================================

app.get("/reverse-geocode", async (req, res) => {
  try {
    const latitude = Number(req.query.latitude);
    const longitude = Number(req.query.longitude);

    if (!validarCoordenadas(latitude, longitude)) {
      return res.status(400).json({
        erro: "Coordenadas inválidas."
      });
    }

    const chave =
      `reverse:${latitude.toFixed(4)}:${longitude.toFixed(4)}`;

    let dados = obterCache(chave);

    if (!dados) {
      const url =
        "https://nominatim.openstreetmap.org/reverse" +
        `?lat=${latitude}&lon=${longitude}` +
        "&format=jsonv2&accept-language=pt-BR";

      dados = await consultarNominatim(url);

      salvarCache(chave, dados, CACHE_GEOCODIFICACAO);
    }

    const endereco = dados.address || {};

    const nome =
      endereco.city ||
      endereco.town ||
      endereco.municipality ||
      endereco.village ||
      endereco.county;

    if (!nome) {
      return res.status(404).json({
        erro: "Não foi possível identificar sua cidade."
      });
    }

    res.json({
      nome,
      bairro:
        endereco.suburb ||
        endereco.neighbourhood ||
        endereco.quarter ||
        "",
      estado: endereco.state || "",
      pais: endereco.country || "Brasil",
      latitude,
      longitude
    });

  } catch (erro) {
    enviarErro(res, erro);
  }
});

// ==========================================
// LOCALIZAR BAIRRO
// ==========================================

app.get("/geocode/:bairro", async (req, res) => {
  try {
    const bairro = String(req.params.bairro || "").trim();
    const cidade = String(req.query.cidade || "").trim();

    if (!bairro || !cidade) {
      return res.status(400).json({
        erro: "Informe o bairro e a cidade."
      });
    }

    const consulta = `${bairro}, ${cidade}, Brasil`;
    const chave = `bairro:${consulta.toLowerCase()}`;

    let dados = obterCache(chave);

    if (!dados) {
      const url =
        "https://nominatim.openstreetmap.org/search" +
        `?q=${encodeURIComponent(consulta)}` +
        "&format=jsonv2&limit=1&countrycodes=br";

      dados = await consultarNominatim(url);

      if (!dados.length) {
        return res.status(404).json({
          erro: "Não foi possível localizar esse bairro."
        });
      }

      dados = {
        latitude: Number(dados[0].lat),
        longitude: Number(dados[0].lon),
        nome: dados[0].display_name
      };

      salvarCache(chave, dados, CACHE_GEOCODIFICACAO);
    }

    res.json(dados);

  } catch (erro) {
    enviarErro(res, erro);
  }
});

// ==========================================
// LISTAR OCORRÊNCIAS
// ==========================================

app.get("/api/occurrences", async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ erro: "Banco de dados não configurado no servidor." });
    }

    const { data, error } = await supabase
      .from("occurrences")
      .select("*")
      .order("dataRegistro", { ascending: false });

    if (error) {
      console.error("Erro ao buscar ocorrências no Supabase:", {
        code: error.code,
        message: error.message,
        details: error.details,
        hint: error.hint
      });

      return res.status(500).json({
        erro: "Não foi possível buscar os relatos comunitários.",
        codigo: error.code || null
      });
    }

    res.set("Cache-Control", "no-store");
    res.json((data || []).map(ocorrencia => ({
      ...ocorrencia,
      dataRegistro: ocorrencia.dataRegistro
    })));

  } catch (erro) {
    enviarErro(res, erro, 500);
  }
});

// ==========================================
// CADASTRAR OCORRÊNCIA
// ==========================================

app.post("/api/occurrences", async (req, res) => {
  try {
    if (!supabase) {
      return res.status(503).json({ erro: "Banco de dados não configurado no servidor." });
    }

    const {
      nome,
      cidade,
      bairro,
      nivel,
      descricao,
      latitude,
      longitude,
      estado,
      pais
    } = req.body || {};

    const niveisValidos = ["Alto", "Médio", "Baixo"];

    if (
      typeof nome !== "string" ||
      typeof cidade !== "string" ||
      typeof bairro !== "string" ||
      !nome.trim() ||
      !cidade.trim() ||
      !bairro.trim() ||
      !niveisValidos.includes(nivel)
    ) {
      return res.status(400).json({
        erro: "Preencha corretamente nome, cidade, bairro e nível."
      });
    }

    const lat = Number(latitude);
    const lon = Number(longitude);

    if (!validarCoordenadas(lat, lon)) {
      return res.status(400).json({
        erro: "As coordenadas do relato são inválidas."
      });
    }

    if (
      typeof descricao !== "string" ||
      descricao.length > 500 ||
      nome.length > 70 ||
      cidade.length > 100 ||
      bairro.length > 100
    ) {
      return res.status(400).json({
        erro: "Os campos enviados excedem o tamanho permitido."
      });
    }

    const novaOcorrencia = {
      nome: nome.trim(),
      cidade: cidade.trim(),
      bairro: bairro.trim(),
      nivel,
      descricao: descricao.trim(),
      latitude: lat,
      longitude: lon,
      estado: typeof estado === "string" ? estado.trim() : null,
      pais: typeof pais === "string" ? pais.trim() : "Brasil"
    };

    const { data, error } = await supabase
      .from("occurrences")
      .insert(novaOcorrencia)
      .select()
      .single();

    if (error) {
      console.error("Erro ao cadastrar ocorrência:", error);

      return res.status(500).json({
        erro: "Não foi possível registrar o relato no banco de dados."
      });
    }

    res.status(201).json({
      mensagem: "Relato registrado com sucesso.",
      ocorrencia: data
    });

  } catch (erro) {
    enviarErro(res, erro, 500);
  }
});

// ==========================================
// ROTAS DA API NÃO ENCONTRADAS
// ==========================================

app.use("/api", (req, res) => {
  res.status(404).json({
    erro: "Rota da API não encontrada."
  });
});

// ==========================================
// TRATAMENTO GERAL DE ERROS
// ==========================================

app.use((erro, req, res, next) => {
  console.error("Erro não tratado:", erro);

  if (res.headersSent) {
    return next(erro);
  }

  res.status(500).json({
    erro: "Ocorreu um erro interno no servidor."
  });
});

// ==========================================
// INICIAR SERVIDOR
// ==========================================

app.listen(PORT, () => {
  console.log(`Alerta de Alagamento rodando na porta ${PORT}`);
  console.log("Integração com Supabase configurada.");
});
