// ==========================================================================
// PIX AUTOMÁTICO — gera BR Code (Copia e Cola) + QR Code únicos por compra
// O pagamento é confirmado pelo Cloudflare Worker (worker/pix-worker.js),
// que marca a cobrança como "pago" e libera o jogo na conta do jogador.
// ==========================================================================

// Endereço do Worker (mesmo domínio do site, rota /api/*)
const PIX_WORKER_URL = "https://areadojogador.workinstore.org/api";
const PIX_VALIDADE_MINUTOS = 30;

function cardTemPixAutomatico(card) {
    return !!(card && card.pix_chave_qr && card.pix_nome_recebedor && pixValorParaNumero(card.pix_valor || card.preco) > 0);
}

function pixValorParaNumero(texto) {
    if (!texto) return 0;
    let t = String(texto).replace(/[^\d,\.]/g, "");
    if (t.includes(",")) t = t.replace(/\./g, "").replace(",", ".");
    const n = parseFloat(t);
    return isNaN(n) ? 0 : Math.round(n * 100) / 100;
}

function pixSemAcento(texto, max) {
    return String(texto || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .replace(/[^A-Za-z0-9 ]/g, "").trim().toUpperCase().substring(0, max);
}

function pixNormalizarChave(chave) {
    const c = String(chave || "").trim();
    if (c.includes("@")) return c.toLowerCase();                       // e-mail
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(c)) return c.toLowerCase(); // aleatória
    if (c.startsWith("+")) return "+" + c.replace(/\D/g, "");           // telefone
    const digitos = c.replace(/\D/g, "");
    if (digitos.length === 11 && validarCPF(digitos)) return digitos;   // CPF
    if (digitos.length === 14) return digitos;                          // CNPJ
    if (digitos.length === 10 || digitos.length === 11) return "+55" + digitos; // telefone sem +55
    return c;
}

function validarCPF(cpf) {
    cpf = String(cpf || "").replace(/\D/g, "");
    if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
    let soma = 0;
    for (let i = 0; i < 9; i++) soma += parseInt(cpf[i]) * (10 - i);
    let d1 = (soma * 10) % 11; if (d1 === 10) d1 = 0;
    if (d1 !== parseInt(cpf[9])) return false;
    soma = 0;
    for (let i = 0; i < 10; i++) soma += parseInt(cpf[i]) * (11 - i);
    let d2 = (soma * 10) % 11; if (d2 === 10) d2 = 0;
    return d2 === parseInt(cpf[10]);
}

function pixCampo(id, valor) {
    return id + String(valor.length).padStart(2, "0") + valor;
}

function pixCRC16(payload) {
    let crc = 0xFFFF;
    for (let i = 0; i < payload.length; i++) {
        crc ^= payload.charCodeAt(i) << 8;
        for (let j = 0; j < 8; j++) {
            crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
            crc &= 0xFFFF;
        }
    }
    return crc.toString(16).toUpperCase().padStart(4, "0");
}

// Monta o código "Copia e Cola" no padrão BR Code do Banco Central
function gerarBRCodePix({ chave, nome, cidade, valor, txid }) {
    const conta = pixCampo("00", "br.gov.bcb.pix") + pixCampo("01", pixNormalizarChave(chave));
    let payload =
        pixCampo("00", "01") +
        pixCampo("01", "12") +                       // 12 = uso único
        pixCampo("26", conta) +
        pixCampo("52", "0000") +
        pixCampo("53", "986") +
        pixCampo("54", valor.toFixed(2)) +
        pixCampo("58", "BR") +
        pixCampo("59", pixSemAcento(nome, 25) || "RECEBEDOR") +
        pixCampo("60", pixSemAcento(cidade, 15) || "BRASIL") +
        pixCampo("62", pixCampo("05", txid));
    payload += "6304";
    return payload + pixCRC16(payload);
}

function gerarTxidPix(identificador) {
    const prefixo = pixSemAcento(identificador, 10).replace(/ /g, "");
    const alfabeto = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const bytes = new Uint8Array(25);
    crypto.getRandomValues(bytes);
    let aleatorio = "";
    for (let i = 0; i < 25 - prefixo.length; i++) aleatorio += alfabeto[bytes[i] % alfabeto.length];
    return (prefixo + aleatorio).substring(0, 25);
}

function gerarImagemQrPix(texto) {
    const qr = qrcode(0, "M");
    qr.addData(texto);
    qr.make();
    return qr.createDataURL(8, 2);
}

function formatarCPFDigitado(valor) {
    const d = valor.replace(/\D/g, "").substring(0, 11);
    return d.replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d{1,2})$/, "$1-$2");
}

let pixListenerAtivo = null;
let pixCardAtual = null;

function abrirModalPixAutomatico(card, cardId) {
    pixCardAtual = { card, cardId };
    const modal = document.getElementById("modal-pix-automatico");
    const valor = pixValorParaNumero(card.pix_valor || card.preco);
    document.getElementById("titulo-pix-automatico").innerText = `Comprar: ${card.titulo}`;
    document.getElementById("texto-valor-pix-automatico").innerText = valor.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
    document.getElementById("form-dados-pagador").style.display = "block";
    document.getElementById("area-pix-gerado").style.display = "none";
    document.getElementById("erro-pagador").style.display = "none";
    const nomeSalvo = [dadosClienteAtual.nome, dadosClienteAtual.sobrenome].filter(Boolean).join(" ");
    document.getElementById("pagador-nome").value = nomeSalvo || "";
    document.getElementById("pagador-cpf").value = "";
    modal.classList.add("active");
}

function fecharModalPixAutomatico() {
    document.getElementById("modal-pix-automatico").classList.remove("active");
    if (pixListenerAtivo) { pixListenerAtivo.off(); pixListenerAtivo = null; }
}

function mostrarErroPagador(msg) {
    const el = document.getElementById("erro-pagador");
    el.innerText = msg;
    el.style.display = "block";
}

function atualizarStatusPixNaTela(status) {
    const el = document.getElementById("status-pix-automatico");
    el.className = "status-pix " + (status || "pendente");
    if (status === "pago") el.innerText = "✅ PAGO! Jogo liberado na sua conta.";
    else if (status === "expirado") el.innerText = "⌛ Este Pix expirou. Gere um novo.";
    else el.innerText = "⏳ Aguardando pagamento...";
}

async function gerarPixParaCompra(e) {
    e.preventDefault();
    if (!pixCardAtual || !usuarioLogadoUid) return;
    const nome = document.getElementById("pagador-nome").value.trim().replace(/\s+/g, " ");
    const cpf = document.getElementById("pagador-cpf").value.replace(/\D/g, "");
    if (nome.split(" ").length < 2) return mostrarErroPagador("Digite seu nome completo (nome e sobrenome).");
    if (!validarCPF(cpf)) return mostrarErroPagador("CPF inválido. Confira os números.");

    const { card, cardId } = pixCardAtual;
    const valor = pixValorParaNumero(card.pix_valor || card.preco);
    const txid = gerarTxidPix(card.pix_identificador || "PATCH");
    const copiaCola = gerarBRCodePix({
        chave: card.pix_chave_qr, nome: card.pix_nome_recebedor,
        cidade: card.pix_cidade, valor, txid
    });

    const btn = document.getElementById("btn-gerar-pix");
    btn.disabled = true; btn.innerText = "GERANDO...";
    try {
        const agora = Date.now();
        const cobranca = {
            txid, uid: usuarioLogadoUid, card_id: cardId, titulo: card.titulo || "",
            valor: valor.toFixed(2), chave: pixNormalizarChave(card.pix_chave_qr),
            pagador_nome: nome, pagador_cpf: cpf, copia_cola: copiaCola,
            status: "pendente", criado_em: agora, expira_em: agora + PIX_VALIDADE_MINUTOS * 60000
        };
        await database.ref(`cobrancas_pix/${txid}`).set(cobranca);
        await database.ref(`usuarios/${usuarioLogadoUid}/pix_cobrancas/${txid}`).set({ card_id: cardId, status: "pendente", criado_em: agora });

        document.getElementById("img-qr-pix-automatico").src = gerarImagemQrPix(copiaCola);
        document.getElementById("texto-cc-pix-automatico").value = copiaCola;
        document.getElementById("texto-txid-pix-automatico").innerText = txid;
        const btnCC = document.getElementById("btn-copiar-cc-pix-automatico");
        btnCC.onclick = () => ejecutarCopiaGamerBlindada(copiaCola, btnCC);
        document.getElementById("form-dados-pagador").style.display = "none";
        document.getElementById("area-pix-gerado").style.display = "block";
        atualizarStatusPixNaTela("pendente");

        if (pixListenerAtivo) pixListenerAtivo.off();
        pixListenerAtivo = database.ref(`cobrancas_pix/${txid}/status`);
        pixListenerAtivo.on("value", snap => {
            const st = snap.val();
            atualizarStatusPixNaTela(st);
            if (st === "pago") {
                pixListenerAtivo.off(); pixListenerAtivo = null;
                setTimeout(() => { if (typeof povoarVitrineDeVendasCliente === "function") povoarVitrineDeVendasCliente((dadosClienteAtual.jogos_liberados) || {}); }, 1500);
            }
        });
    } catch (err) {
        mostrarErroPagador("Não foi possível gerar o Pix: " + err.message);
    } finally {
        btn.disabled = false; btn.innerText = "GERAR QR CODE PIX";
    }
}

document.addEventListener("DOMContentLoaded", () => {
    const form = document.getElementById("form-dados-pagador");
    if (form) form.addEventListener("submit", gerarPixParaCompra);
    const btnFechar = document.getElementById("btn-fechar-pix-automatico");
    if (btnFechar) btnFechar.addEventListener("click", fecharModalPixAutomatico);
    const cpf = document.getElementById("pagador-cpf");
    if (cpf) cpf.addEventListener("input", () => { cpf.value = formatarCPFDigitado(cpf.value); });
});
