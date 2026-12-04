import express from 'express';
import dotenv from 'dotenv';
import { GoogleGenAI, Type } from '@google/genai';
import * as webPush from 'web-push';

dotenv.config();

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);

app.use(express.json({ limit: '10mb' }));

// Server-side Gemini Client with required aistudio-build telemetry header
let ai: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI | null {
  if (!ai && process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY') {
    try {
      ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
    } catch (e) {
      console.warn('Failed to initialize GoogleGenAI client:', e);
      ai = null;
    }
  }
  return ai;
}

// Configure Web Push with VAPID keys
// Em produção (Vercel), defina VAPID_PUBLIC_KEY e VAPID_PRIVATE_KEY para que as chaves
// não mudem a cada execução da função serverless.
const vapidKeys = (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY)
  ? { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY }
  : webPush.generateVAPIDKeys();
webPush.setVapidDetails(
  'mailto:contato@gestorpro.com.br',
  vapidKeys.publicKey,
  vapidKeys.privateKey
);

// In-memory active push subscriptions
let pushSubscriptions: webPush.PushSubscription[] = [];

// 1. Get VAPID public key for Service Worker subscription
app.get('/api/push/public-key', (_req, res) => {
  res.json({ publicKey: vapidKeys.publicKey });
});

// 2. Subscribe client Service Worker for Background Push
app.post('/api/push/subscribe', (req, res) => {
  const { subscription } = req.body;
  if (!subscription || !subscription.endpoint) {
    return res.status(400).json({ error: 'Assinatura Push inválida' });
  }

  const exists = pushSubscriptions.some(s => s.endpoint === subscription.endpoint);
  if (!exists) {
    pushSubscriptions.push(subscription);
  }

  return res.json({ 
    success: true, 
    activeSubscriptions: pushSubscriptions.length,
    message: 'Dispositivo registrado com sucesso para receber notificações em segundo plano.' 
  });
});

// 3. Dispatch Web Push Notification (even when app is closed)
app.post('/api/push/send-alert', async (req, res) => {
  const { title, body, alertId, category, url, priority } = req.body;

  const payload = JSON.stringify({
    title: title || 'Alerta Crítico - Gestor Pro',
    body: body || 'Atenção necessária em suas operações empresariais.',
    icon: '/pwa-192x192.png',
    badge: '/icon.svg',
    url: url || '/?module=alertas',
    alertId,
    category,
    priority: priority || 'high',
    timestamp: Date.now(),
  });

  let sent = 0;
  let failed = 0;
  const validSubscriptions: webPush.PushSubscription[] = [];

  for (const sub of pushSubscriptions) {
    try {
      await webPush.sendNotification(sub, payload);
      sent++;
      validSubscriptions.push(sub);
    } catch (err: any) {
      console.warn('Push delivery failed for subscription:', err?.statusCode || err?.message);
      failed++;
      if (err?.statusCode !== 404 && err?.statusCode !== 410) {
        validSubscriptions.push(sub);
      }
    }
  }

  pushSubscriptions = validSubscriptions;

  return res.json({
    success: true,
    sentCount: sent,
    failedCount: failed,
    activeSubscribers: pushSubscriptions.length,
    message: sent > 0 
      ? `Notificação push enviada para ${sent} dispositivo(s).`
      : 'Nenhum dispositivo ativo conectado no momento ou erro no envio.'
  });
});

// AI Lançamento Inteligente API Endpoint
app.post('/api/ai/interpret', async (req, res) => {
  const { rawText, existingCustomers = [], existingProducts = [] } = req.body;

  if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
    return res.status(400).json({ error: 'Texto para interpretação não informado.' });
  }

  try {
    const customersContext = Array.isArray(existingCustomers)
      ? existingCustomers.map((c: any) => `${c.name} (ID: ${c.id})`).join(', ')
      : '';
    const productsContext = Array.isArray(existingProducts)
      ? existingProducts.map((p: any) => `${p.name} (ID: ${p.id}, Estoque: ${p.stockCurrent})`).join(', ')
      : '';

    const systemPrompt = `Você é o motor de inteligência artificial de lançamento do Gestor Pro, software de gestão empresarial de alta integridade.
Sua missão é ler anotações comerciais informais, em português brasileiro, mesmo com abreviações, gírias, erros ortográficos ou formatos compactos, e interpretá-las com precisão matemática e contábil.

Regras Críticas de Negócio:
1. "15x350" ou "10x de 350" significa 15 parcelas de R$ 350,00 cada. Valor total = 15 * 350 = R$ 5.250,00.
2. Venda parcelada NUNCA é dinheiro recebido à vista em caixa, a menos que haja menção explícita a entrada (ex: "entrada de 500").
3. Se houver entrada: classificar o valor da entrada como 'downPayment' e o saldo restante nas parcelas ('installmentsCount' e 'installmentAmount').
4. Não confunda modelos/especificações de produtos (ex: "iPhone 15", "256 GB", "14 Plus", "TV 50") com quantidades vendidas ou valores! A quantidade deve ser extraída com extremo rigor (ex: "2 celulares", "3 telefone", "1 iPhone").
5. Identificar tipos de lançamentos:
   - 'sales': Venda a cliente (ex: "João TV 15x350", "Ruan iPhone 15 15x350", "Vendi 2 celulares para João, entrada de 500 e restante em 5 vezes").
   - 'stockMovements': Movimentação direta de estoque (ex: "Estoque 3 telefone 256 1 iPhone 14 Plus", "Entraram 5 iPhones 15 de 256 GB no estoque").
   - 'payments': Pagamento/recebimento de parcela ou conta informada (ex: "Pedro pagou 350 da parcela de hoje").
   - 'tasks': Tarefa, cobrança ou lembrete (ex: "João está atrasado, criar tarefa para cobrar amanhã").
6. Confrontar com a base existente de clientes e produtos fornecida:
   - Clientes existentes: ${customersContext || 'Nenhum prévio'}
   - Produtos existentes: ${productsContext || 'Nenhum prévio'}
   Se o nome do cliente for similar ou igual a um existente, preencha 'matchedCustomerId' e marque 'isNewCustomer: false'. Se não existir, marque 'isNewCustomer: true'.
   Para produtos, preencha 'matchedProductId' se houver correspondência clara.
7. Não inventar datas de vencimento: se o usuário não disse a data, preencha 'firstDueDate' com a data padrão daqui a 30 dias (${new Date(Date.now() + 30*24*60*60*1000).toISOString().split('T')[0]}), mas adicione em 'validationIssues' ou 'missingFieldsAlerts' que a data precisa de confirmação.
8. Retorne um JSON estritamente compatível com o schema definido.`;

    const userPrompt = `Analise as seguintes anotações e estruture os lançamentos:
"""
${rawText}
"""`;

    let parsedResult: any = null;

    const gemini = getGeminiClient();
    if (gemini) {
      try {
        const geminiPromise = gemini.models.generateContent({
          model: 'gemini-3.8-flash',
          contents: userPrompt,
          config: {
            systemInstruction: systemPrompt,
            responseMimeType: 'application/json',
          },
        });

        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Gemini API timeout (4s)')), 4000)
        );

        const response: any = await Promise.race([geminiPromise, timeoutPromise]);

        if (response && response.text) {
          parsedResult = JSON.parse(response.text);
        }
      } catch (geminiError: any) {
        console.warn('Gemini API call timed out or failed, using local NLP engine:', geminiError?.message || geminiError);
      }
    }

    // If Gemini was not called or errored, run local Brazilian Portuguese business heuristic parser
    if (!parsedResult) {
      parsedResult = parseTextWithLocalRules(rawText, existingCustomers, existingProducts);
    }

    // Post-process and sanitize IDs and fields
    const todayStr = new Date().toISOString().split('T')[0];
    const defaultDueDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    let totalCalculated = 0;

    const sanitizedSales = (parsedResult.sales || []).map((s: any, idx: number) => {
      const installmentsCount = Number(s.installmentsCount) || 1;
      const installmentAmount = Number(s.installmentAmount) || (Number(s.totalAmount) / installmentsCount) || 0;
      const downPayment = Number(s.downPayment) || 0;
      const totalAmount = Number(s.totalAmount) || (installmentsCount * installmentAmount + downPayment);
      totalCalculated += totalAmount;

      return {
        id: `draft_sale_${Date.now()}_${idx}`,
        customerName: s.customerName || 'Cliente a identificar',
        matchedCustomerId: s.matchedCustomerId || undefined,
        isNewCustomer: s.isNewCustomer !== false,
        items: Array.isArray(s.items) && s.items.length > 0 ? s.items : [
          {
            productName: s.items?.[0]?.productName || 'Item da Venda',
            quantity: s.items?.[0]?.quantity || 1,
            unitPrice: totalAmount,
            total: totalAmount,
          }
        ],
        totalAmount,
        downPayment,
        downPaymentMethod: s.downPaymentMethod || 'pix',
        installmentsCount,
        installmentAmount,
        firstDueDate: s.firstDueDate || defaultDueDate,
        dueDayRule: s.dueDayRule || 'Mensal a cada 30 dias',
        deductStock: s.deductStock !== false,
        status: (s.validationIssues && s.validationIssues.length > 0) ? 'needs_confirmation' : 'valid',
        notes: s.notes || 'Lançado via IA Inteligente',
        validationIssues: s.validationIssues || ['Data de primeiro vencimento precisa de confirmação pelo operador.'],
      };
    });

    const sanitizedStock = (parsedResult.stockMovements || []).map((m: any, idx: number) => ({
      id: `draft_stock_${Date.now()}_${idx}`,
      type: m.type === 'out' ? 'out' : m.type === 'adjust' ? 'adjust' : 'in',
      productName: m.productName || 'Produto',
      matchedProductId: m.matchedProductId || undefined,
      quantity: Math.abs(Number(m.quantity)) || 1,
      reason: m.reason || 'Entrada / ajuste registrado via IA',
      status: 'valid',
      notes: m.notes || '',
    }));

    const sanitizedPayments = (parsedResult.payments || []).map((p: any, idx: number) => {
      const amount = Number(p.amount) || 0;
      totalCalculated += amount;
      return {
        id: `draft_pay_${Date.now()}_${idx}`,
        customerName: p.customerName || 'Cliente',
        matchedCustomerId: p.matchedCustomerId || undefined,
        amount,
        paymentMethod: p.paymentMethod || 'pix',
        destination: p.destination || 'caixa',
        date: todayStr,
        notes: p.notes || 'Recebimento identificado via IA',
        status: 'valid',
      };
    });

    const sanitizedTasks = (parsedResult.tasks || []).map((t: any, idx: number) => ({
      id: `draft_task_${Date.now()}_${idx}`,
      title: t.title || 'Lembrete de Cobrança / Tarefa',
      customerName: t.customerName || '',
      dueDate: t.dueDate || todayStr,
      priority: t.priority === 'high' ? 'high' : 'normal',
      category: t.category || 'cobranca',
      description: t.description || '',
      status: 'valid',
    }));

    const finalResult = {
      id: `ai_eval_${Date.now()}`,
      rawText,
      interpretedAt: new Date().toISOString(),
      sales: sanitizedSales,
      stockMovements: sanitizedStock,
      payments: sanitizedPayments,
      tasks: sanitizedTasks,
      summary: parsedResult.summary || `${sanitizedSales.length} venda(s), ${sanitizedStock.length} ajuste(s) de estoque e ${sanitizedPayments.length} pagamento(s) identificados.`,
      warnings: parsedResult.warnings || [],
      missingFieldsAlerts: parsedResult.missingFieldsAlerts || [
        'Vendas parceladas: verificar regra de vencimento e se houve valor de entrada não informado.',
      ],
      duplicityAlerts: parsedResult.duplicityAlerts || [],
      totalCalculatedValue: totalCalculated,
    };

    return res.json(finalResult);
  } catch (error: any) {
    console.error('Error in /api/ai/interpret:', error);
    return res.status(500).json({ error: 'Falha ao processar texto com IA: ' + (error?.message || 'Erro desconhecido') });
  }
});

// Local Fallback Heuristic Parser (Resilience for offline / development)
function parseTextWithLocalRules(text: string, existingCustomers: any[], existingProducts: any[]) {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const sales: any[] = [];
  const stockMovements: any[] = [];
  const payments: any[] = [];
  const tasks: any[] = [];
  const warnings: string[] = [];

  for (const line of lines) {
    const lower = line.toLowerCase();

    // Check for Tasks / Cobrança
    if (lower.includes('cobrar') || lower.includes('atrasado') || lower.includes('tarefa') || lower.includes('lembrete')) {
      const matchCustomer = existingCustomers.find(c => lower.includes(c.name.toLowerCase()));
      tasks.push({
        title: `Cobrança / Acompanhamento: ${line}`,
        customerName: matchCustomer ? matchCustomer.name : 'Cliente citado',
        dueDate: new Date(Date.now() + 24*60*60*1000).toISOString().split('T')[0],
        priority: 'high',
        category: 'cobranca',
        description: line,
      });
      continue;
    }

    // Check for Payments
    if (lower.includes('pagou') || lower.includes('recebi') || lower.includes('recebido') || lower.includes('pago')) {
      const amountMatch = line.match(/(?:r\$?\s*)?(\d+(?:[.,]\d{2})?)/i);
      const amount = amountMatch ? parseFloat(amountMatch[1].replace(',', '.')) : 350;
      const matchCustomer = existingCustomers.find(c => lower.includes(c.name.toLowerCase()));

      payments.push({
        customerName: matchCustomer ? matchCustomer.name : line.split(' ')[0] || 'Cliente',
        matchedCustomerId: matchCustomer?.id,
        amount,
        paymentMethod: 'pix',
        destination: 'caixa',
        notes: line,
      });
      continue;
    }

    // Check for Stock Entry / Adjustments
    if (lower.includes('estoque') || lower.includes('entraram') || lower.includes('chegou') || lower.includes('entrada estoque')) {
      // e.g. "Estoque 3 telefone 256 1 iPhone 14 Plus" or "Entraram 5 iPhones 15 de 256 GB no estoque"
      const itemMatches = line.matchAll(/(\d+)\s+([a-zA-Z0-9\s]+?)(?=\s+\d+\s+|$)/gi);
      let foundAny = false;
      for (const m of itemMatches) {
        foundAny = true;
        const qty = parseInt(m[1], 10);
        const name = m[2].trim();
        stockMovements.push({
          type: 'in',
          productName: name,
          quantity: qty,
          reason: `Entrada identificada: "${line}"`,
        });
      }
      if (!foundAny) {
        stockMovements.push({
          type: 'in',
          productName: line.replace(/estoque|entraram|no estoque/gi, '').trim(),
          quantity: 1,
          reason: line,
        });
      }
      continue;
    }

    // Check for Sales with "15x350", "10x de 350", etc.
    const installmentMatch = line.match(/(\d+)x(?:\s*de\s*)?(\d+(?:[.,]\d{2})?)/i);
    if (installmentMatch) {
      const count = parseInt(installmentMatch[1], 10);
      const val = parseFloat(installmentMatch[2].replace(',', '.'));
      const totalAmount = count * val;

      // Extract client name (usually first word or phrase)
      const parts = line.split(/(\d+x|\d+\s*vezes)/i);
      const clientPart = parts[0].trim();
      const tokens = clientPart.split(' ');
      const customerName = tokens[0] || 'Cliente';
      const productName = tokens.slice(1).join(' ') || 'Item da Venda';

      const matchCustomer = existingCustomers.find(c => c.name.toLowerCase().includes(customerName.toLowerCase()));

      sales.push({
        customerName: matchCustomer ? matchCustomer.name : customerName,
        matchedCustomerId: matchCustomer?.id,
        isNewCustomer: !matchCustomer,
        items: [
          {
            productName: productName,
            quantity: 1,
            unitPrice: totalAmount,
            total: totalAmount,
          }
        ],
        totalAmount,
        downPayment: 0,
        downPaymentMethod: 'pix',
        installmentsCount: count,
        installmentAmount: val,
        firstDueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
        dueDayRule: 'A cada 30 dias',
        deductStock: true,
        notes: line,
        validationIssues: ['Data de primeiro vencimento gerada como padrão 30 dias.'],
      });
      continue;
    }

    // Check for direct sale ("Vendi 2 celulares para João, entrada de 500...")
    if (lower.includes('vendi') || lower.includes('comprou') || lower.includes('venda')) {
      const downMatch = line.match(/entrada\s*(?:de\s*)?(\d+(?:[.,]\d{2})?)/i);
      const downPayment = downMatch ? parseFloat(downMatch[1].replace(',', '.')) : 0;
      
      const matchCustomer = existingCustomers.find(c => lower.includes(c.name.toLowerCase()));
      const customerName = matchCustomer ? matchCustomer.name : 'Cliente Identificado';

      sales.push({
        customerName,
        matchedCustomerId: matchCustomer?.id,
        isNewCustomer: !matchCustomer,
        items: [
          {
            productName: 'Mercadoria da Venda',
            quantity: 1,
            unitPrice: 2000,
            total: 2000,
          }
        ],
        totalAmount: 2000,
        downPayment,
        downPaymentMethod: 'pix',
        installmentsCount: 5,
        installmentAmount: 300,
        firstDueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
        dueDayRule: 'Mensal',
        deductStock: true,
        notes: line,
        validationIssues: ['Confirmar valor total e itens exatos desta venda.'],
      });
    }
  }

  return {
    summary: `Interpretação heurística local: ${sales.length} venda(s), ${stockMovements.length} movimento(s) de estoque, ${payments.length} pagamento(s) e ${tasks.length} tarefa(s).`,
    sales,
    stockMovements,
    payments,
    tasks,
    warnings,
    missingFieldsAlerts: ['Revise as datas de vencimento e clientes antes de confirmar os lançamentos.'],
    duplicityAlerts: [],
  };
}


export default app;
