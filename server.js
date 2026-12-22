const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const OpenAI = require('openai');
const path = require('path');

// Import shared tools
const { 
  CUSTOMER_TOOLS, 
  executeCustomerTool, 
  CUSTOMER_SYSTEM_PROMPT 
} = require('./shared/tools/customerTools.cjs');

// Load environment variables
dotenv.config();

const app = express();
const PORT = process.env.BACKEND_PORT || process.env.PORT || 3010;

// ---------------------------------------------------------------------------
// The chat routes spend our Azure OpenAI key, so they are not open to the world
// (td-20261222121603138603). Until 22.12.2026 this was cors() for every origin,
// a 10 MB body limit, no rate limit, and a raw /api/chat/completions passthrough.
// ---------------------------------------------------------------------------

// Client IP behind nginx: the container nginx (and the host nginx in front of
// it) APPEND the peer to X-Forwarded-For. Trusting only loopback and private
// hops makes req.ip the rightmost untrusted address, the real client, so a
// spoofed X-Forwarded-For prefix is ignored.
app.set('trust proxy', 'loopback, uniquelocal');

// Origins allowed to call the API from a browser, besides the page's own origin.
// Same-origin is always allowed: the demo page and this API share a host, which
// is how production works. CHAT_ALLOWED_ORIGINS (comma-separated) adds e.g. the
// CRA dev server.
const ALLOWED_ORIGINS = new Set(
  (process.env.CHAT_ALLOWED_ORIGINS || 'http://localhost:3000')
    .split(',').map((o) => o.trim()).filter(Boolean)
);

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // not a cross-origin browser request; the rate limit still applies
  if (ALLOWED_ORIGINS.has(origin)) return true;
  let originHost;
  try { originHost = new URL(origin).hostname; } catch { return false; }
  // req.hostname honours X-Forwarded-Host only from a trusted proxy hop
  // (trust proxy above); from anyone else it is the Host header.
  return originHost === req.hostname;
}

app.use(cors((req, cb) => cb(null, { origin: originAllowed(req) })));
app.use('/api', (req, res, next) => {
  if (!originAllowed(req)) return res.status(403).json({ error: 'Origin not allowed' });
  next();
});

// Per-client fixed-window rate limit on the routes that call OpenAI. In-memory,
// which is right for the single demo process. CHAT_RATE_LIMIT requests per
// CHAT_RATE_WINDOW_MS per client IP.
const RATE_LIMIT = parseInt(process.env.CHAT_RATE_LIMIT || '20', 10);
const RATE_WINDOW_MS = parseInt(process.env.CHAT_RATE_WINDOW_MS || String(10 * 60 * 1000), 10);
const rateHits = new Map(); // ip -> { count, resetAt }
setInterval(() => {
  const now = Date.now();
  for (const [ip, e] of rateHits) if (e.resetAt <= now) rateHits.delete(ip);
}, 60 * 1000).unref();

// Rate-limit key: IPv4 as is (IPv4-mapped IPv6 unwrapped); IPv6 by its /64,
// since one client typically holds a whole /64 and could rotate addresses in it.
function rateKey(ip) {
  if (!ip) return 'unknown';
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return mapped[1];
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : null;
  const groups = t === null ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  return groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':') + '::/64';
}

// Global daily request budget: the real ceiling on spend, because the per-client
// limit alone grows with the number of clients. CHAT_DAILY_BUDGET requests per UTC
// day across everyone; past it the assistant answers 503 until midnight UTC.
const DAILY_BUDGET = parseInt(process.env.CHAT_DAILY_BUDGET || '2000', 10);
let budgetDay = '';
let budgetUsed = 0;

function dailyBudget(req, res, next) {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== budgetDay) { budgetDay = today; budgetUsed = 0; }
  if (budgetUsed >= DAILY_BUDGET) {
    if (budgetUsed === DAILY_BUDGET) console.warn(`⚠️  Chat daily budget of ${DAILY_BUDGET} requests reached for ${today}; answering 503 until 00:00 UTC.`);
    budgetUsed += 1;
    return res.status(503).json({ error: 'The assistant is resting for today, please try again tomorrow' });
  }
  budgetUsed += 1;
  next();
}

function rateLimit(req, res, next) {
  const now = Date.now();
  const ip = rateKey(req.ip);
  let e = rateHits.get(ip);
  if (!e || e.resetAt <= now) { e = { count: 0, resetAt: now + RATE_WINDOW_MS }; rateHits.set(ip, e); }
  e.count += 1;
  if (e.count > RATE_LIMIT) {
    res.set('Retry-After', String(Math.ceil((e.resetAt - now) / 1000)));
    return res.status(429).json({ error: 'Too many requests, please try again later' });
  }
  next();
}

// Input caps, checked before any model call. Model and max_completion_tokens
// are fixed server-side in each route; the caller controls only these.
const MAX_MESSAGE_CHARS = 2000;
const MAX_HISTORY_ITEMS = 20;
const MAX_HISTORY_ITEM_CHARS = 4000; // ~ a 1000-token reply
const MAX_TOOL_CALLS = 5;
const MAX_TOOL_ARG_CHARS = 2000;
const MAX_TOOL_RESULT_CHARS = 4000;
const MAX_CONTEXT_STRING = 200;
const MAX_CART_ITEMS = 100;
const MAX_CART_ITEM_CHARS = 1000;
const TOOL_NAMES = new Set(CUSTOMER_TOOLS.map((t) => (t.function ? t.function.name : t.name)));

const cut = (v, n) => String(v == null ? '' : (typeof v === 'string' ? v : JSON.stringify(v))).slice(0, n);

// History comes back from the client (the server is stateless), so every item
// is REBUILT from a whitelist, never passed through. Only user and assistant
// turns survive, which drops forged system / developer / tool / function turns.
// Assistant turns keep the tool_calls and tool_results that the server itself
// emitted in updatedHistory, limited to known tools and bounded in size,
// because "add those to my cart" resolves products from them. The model sees
// only the last MAX_HISTORY_ITEMS items. The UI sends the WHOLE conversation
// every turn, so a long chat is trimmed, never refused.
function sanitizeHistory(history) {
  if (!Array.isArray(history)) return [];
  const out = [];
  for (const m of history.slice(-MAX_HISTORY_ITEMS)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const item = { role: m.role, content: cut(m.content, MAX_HISTORY_ITEM_CHARS) };
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      const calls = m.tool_calls
        .filter((c) => c && c.function && TOOL_NAMES.has(c.function.name))
        .slice(0, MAX_TOOL_CALLS)
        .map((c) => ({
          id: cut(c.id, 100),
          type: 'function',
          function: { name: c.function.name, arguments: cut(c.function.arguments, MAX_TOOL_ARG_CHARS) },
        }));
      if (calls.length) {
        item.tool_calls = calls;
        item.tool_results = (Array.isArray(m.tool_results) ? m.tool_results : [])
          .filter((r) => r && TOOL_NAMES.has(r.tool_name))
          .slice(0, MAX_TOOL_CALLS)
          .map((r) => {
            const json = JSON.stringify(r.result === undefined ? null : r.result);
            if (json.length <= MAX_TOOL_RESULT_CHARS) return { tool_name: r.tool_name, result: r.result };
            // Over the cap, the result becomes a truncated string: still useful
            // text for the model. The route JSON.stringify()s it again, and
            // escaping can nearly double it, so bound the SERIALISED length,
            // which is what the model sees.
            let t = json.slice(0, MAX_TOOL_RESULT_CHARS);
            while (JSON.stringify(t).length > MAX_TOOL_RESULT_CHARS) t = t.slice(0, Math.floor(t.length * 0.9));
            return { tool_name: r.tool_name, result: t };
          });
      }
    }
    out.push(item);
  }
  return out;
}

// Context is rebuilt with only the fields the routes and tools read: userId /
// user (system prompt, personalisation), currentPage (system prompt), cartItems
// (count in the prompt, passed to the tools).
function sanitizeContext(ctx) {
  const c = ctx && typeof ctx === 'object' && !Array.isArray(ctx) ? ctx : {};
  const out = {};
  for (const k of ['userId', 'user', 'currentPage']) {
    if (c[k] != null && c[k] !== '') out[k] = cut(c[k], MAX_CONTEXT_STRING);
  }
  out.cartItems = (Array.isArray(c.cartItems) ? c.cartItems : [])
    .slice(0, MAX_CART_ITEMS)
    .filter((it) => it && typeof it === 'object' && JSON.stringify(it).length <= MAX_CART_ITEM_CHARS);
  return out;
}

function capInput(req, res, next) {
  const body = req.body || {};
  if (typeof body.message === 'string' && body.message.length > MAX_MESSAGE_CHARS) {
    return res.status(400).json({ error: `Message is limited to ${MAX_MESSAGE_CHARS} characters` });
  }
  body.conversationHistory = sanitizeHistory(body.conversationHistory);
  body.context = sanitizeContext(body.context);
  next();
}

// 256 kB: room for a long chat's full history (trimmed above), far below the old 10 MB.
app.use(express.json({ limit: '256kb' }));
app.use('/api/assistant', rateLimit, dailyBudget, capInput);

// Serve static files from React build
app.use(express.static(path.join(__dirname, 'build')));

// Azure OpenAI configuration.
// Server-only names (OPENAI_MODEL_*). They used to be REACT_APP_OPENAI_*, a
// prefix CRA inlines into the public bundle at build time
// (td-20261222120230855372). The legacy names are still read as a TRANSITION
// fallback, so a deploy before the secret store is renamed keeps chat working;
// remove openaiEnv's fallback once the demos box sets OPENAI_MODEL_*.
const openaiLegacyWarned = new Set();
function openaiEnv(suffix) {
  const current = process.env[`OPENAI_${suffix}`];
  if (current) return current;
  const legacy = process.env[`REACT_APP_OPENAI_${suffix}`];
  if (legacy && !openaiLegacyWarned.has(suffix)) {
    openaiLegacyWarned.add(suffix);
    console.warn(`⚠️  Using legacy REACT_APP_OPENAI_${suffix}; rename it to OPENAI_${suffix} (server-only).`);
  }
  return legacy;
}
const AZURE_CONFIG = {
  apiKey: openaiEnv('MODEL_API_KEY'), // process.env.OPENAI_MODEL_API_KEY (server-only)
  resourceName: openaiEnv('RESOURCE_NAME'),
  deploymentName: openaiEnv('MODEL_DEPLOYMENT') || 'gpt-4',
  apiVersion: openaiEnv('MODEL_API_VERSION') || '2024-02-15-preview'
};

// Construct proper Azure OpenAI endpoint URL
function getAzureEndpoint() {
  const baseURL = openaiEnv('MODEL_URL');
  const resourceName = openaiEnv('RESOURCE_NAME');
  
  if (baseURL) {
    // If full URL is provided, use it directly but ensure it ends correctly
    return baseURL.endsWith('/') ? baseURL.slice(0, -1) : baseURL;
  } else if (resourceName) {
    // If only resource name is provided, construct the URL
    return `https://${resourceName}.openai.azure.com`;
  } else {
    throw new Error('Either OPENAI_MODEL_URL or OPENAI_RESOURCE_NAME must be provided');
  }
}

// Initialize OpenAI client with proper Azure configuration
let openai;

try {
  const azureEndpoint = getAzureEndpoint();
  
  openai = new OpenAI({
    apiKey: AZURE_CONFIG.apiKey,
    baseURL: `${azureEndpoint}/openai/deployments/${AZURE_CONFIG.deploymentName}`,
    defaultQuery: { 
      'api-version': AZURE_CONFIG.apiVersion
    },
    defaultHeaders: {
      'api-key': AZURE_CONFIG.apiKey
    }
  });
  
  console.log('✅ Azure OpenAI client initialized successfully');
  console.log(`   Endpoint: ${azureEndpoint}`);
  console.log(`   Full Base URL: ${azureEndpoint}/openai/deployments/${AZURE_CONFIG.deploymentName}`);
  console.log(`   Deployment: ${AZURE_CONFIG.deploymentName}`);
  console.log(`   API Version: ${AZURE_CONFIG.apiVersion}`);
  console.log(`   API Key: ${AZURE_CONFIG.apiKey ? '[CONFIGURED]' : 'MISSING'}`);
} catch (error) {
  console.error('❌ Failed to initialize Azure OpenAI client:', error.message);
  openai = null;
}

/**
 * Health check endpoint
 */
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});


/**
 * Secure Customer Assistant endpoint
 * Handles customer chat with tool execution server-side
 */
app.post('/api/assistant/customer', async (req, res) => {
  try {
    if (!openai) {
      return res.status(500).json({
        error: 'Azure OpenAI client not properly configured'
      });
    }

    const { message, context = {}, conversationHistory = [] } = req.body;
    
    if (!message) {
      return res.status(400).json({
        error: 'Message is required'
      });
    }

    // Rate limiting and input caps run before this route (rateLimit, capInput).
    const clientIP = req.ip || req.connection.remoteAddress;
    
    // Handle both context.userId (from frontend) and context.user for backward compatibility
    const userId = context.userId || context.user || 'guest';
    console.log(`Customer assistant request from ${clientIP}: "${message.substring(0, 50)}..." for user: ${userId}`);
    
    // Warn about invalid user context
    if (!userId || userId === 'null' || userId === 'undefined' || userId === 'guest') {
      console.warn(`⚠️ WARNING: Customer assistant called with invalid user: '${userId}'. Personalization will not work properly.`);
    }

    // Build conversation with system prompt, history, and new user message
    const messages = [
      {
        role: 'system',
        content: `${CUSTOMER_SYSTEM_PROMPT}

        Current customer context:
        - User ID: ${context.userId || context.user || 'guest'}
        - Cart items: ${context.cartItems?.length || 0} items
        - Current page: ${context.currentPage || 'unknown'}
        - Timestamp: ${new Date().toISOString()}
        
        CRITICAL: Do not include any JSON objects, API responses, or technical data in your responses. 
        Use tools silently and then provide only human-friendly summaries of the results.`
      }
    ];
    
    // Process conversation history to include tool information
    for (const msg of conversationHistory.filter(msg => msg.role !== 'system')) {
      if (msg.role === 'assistant' && msg.tool_calls && msg.tool_results) {
        // Add the assistant message with tool calls
        messages.push({
          role: 'assistant',
          content: msg.content,
          tool_calls: msg.tool_calls
        });
        
        // Add tool results as separate messages
        for (let i = 0; i < msg.tool_calls.length; i++) {
          const toolCall = msg.tool_calls[i];
          const toolResult = msg.tool_results.find(r => r.tool_name === toolCall.function.name);
          if (toolResult) {
            messages.push({
              role: 'tool',
              tool_call_id: toolCall.id,
              content: JSON.stringify(toolResult.result)
            });
          }
        }
      } else {
        // Regular user/assistant messages
        messages.push(msg);
      }
    }
    
    // Add the new user message
    messages.push({
      role: 'user',
      content: message
    });

    // First OpenAI call with tools
    const completion = await openai.chat.completions.create({
      model: AZURE_CONFIG.deploymentName,
      messages,
      tools: CUSTOMER_TOOLS,
      tool_choice: 'auto',
      max_completion_tokens: 1000
    });

    const assistantMessage = completion.choices[0]?.message;
    let finalResponse = '';

    // Debug: Log the initial assistant response to understand what's happening
    console.log('Initial assistant response content:', assistantMessage?.content);
    console.log('Tool calls present:', !!assistantMessage?.tool_calls);

    // Track cart operations for frontend state sync
    const cartOperations = [];

    // Handle tool calls if present
    if (assistantMessage?.tool_calls) {
      console.log(`Executing ${assistantMessage.tool_calls.length} tool(s) for ${context.userId || context.user || 'guest'}`);
      
      // Add assistant message with tool calls to conversation
      messages.push(assistantMessage);

      // Execute each tool call
      for (const toolCall of assistantMessage.tool_calls) {
        try {
          const toolResult = await executeCustomerTool(
            toolCall.function.name,
            JSON.parse(toolCall.function.arguments),
            context.userId || context.user || 'guest',
            context.cartItems || []
          );

          // Track cart operations for frontend sync
          if (toolCall.function.name === 'add_to_cart' && toolResult.success) {
            // For add_to_cart, we need to get the actual product data
            const args = JSON.parse(toolCall.function.arguments);
            const productIdsToAdd = args.productIds || [];
            
            if (productIdsToAdd.length > 0) {
              const productsToAdd = [];
              
              // Check if we just called get_smart_cart_predictions
              const prevToolCalls = messages.filter(m => m.role === 'tool').slice(-5); // Check last 5 tool responses
              let smartCartProducts = [];
              
              for (const toolMsg of prevToolCalls) {
                try {
                  const toolData = JSON.parse(toolMsg.content);
                  if (toolData.products && Array.isArray(toolData.products)) {
                    smartCartProducts = toolData.products;
                    break;
                  }
                } catch (e) {
                  // Continue if parsing fails
                }
              }
              
              // Map each product ID to its full product data
              for (const productId of productIdsToAdd) {
                let product = smartCartProducts.find(p => p.id === productId);
                
                if (!product) {
                  // Fallback: create minimal product object
                  product = {
                    id: productId,
                    name: 'Product',
                    price: 0
                  };
                }
                
                productsToAdd.push(product);
              }
              
              if (productsToAdd.length > 0) {
                cartOperations.push({
                  type: 'add',
                  products: productsToAdd
                });
              }
            }
          } else if (toolCall.function.name === 'remove_from_cart' && toolResult.success) {
            const args = JSON.parse(toolCall.function.arguments);
            const productIdsToRemove = args.productIds || args.productNames || [];
            if (productIdsToRemove.length > 0) {
              cartOperations.push({
                type: 'remove',
                productIds: productIdsToRemove
              });
            }
          }

          // Add tool result to conversation
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: JSON.stringify(toolResult)
          });
        } catch (toolError) {
          console.error(`Tool execution error for ${toolCall.function.name}:`, toolError && toolError.message);
          
          // Provide specific error messages for configuration issues
          let errorMessage = toolError.message || 'An error occurred while processing your request.';
          
          // Make configuration errors more visible
          if (errorMessage.includes('REACT_APP_AITO_URL') || errorMessage.includes('Cannot connect to Aito')) {
            errorMessage = '⚠️ Configuration Error: Unable to connect to Aito server. The backend is not properly configured with REACT_APP_AITO_URL.';
          } else if (errorMessage.includes('REACT_APP_AITO_API_KEY') || errorMessage.includes('authentication failed')) {
            errorMessage = '⚠️ Configuration Error: Aito API authentication failed. The backend is not properly configured with REACT_APP_AITO_API_KEY.';
          } else if (errorMessage.includes('database') || errorMessage.includes('table not found')) {
            errorMessage = '⚠️ Configuration Error: Aito database or table not found. Please check the database configuration.';
          }
          
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: JSON.stringify({
              success: false,
              message: errorMessage,
              error: true
            })
          });
        }
      }

      // Get final response from OpenAI after tool execution
      // Add explicit instruction to prevent JSON leaking into the response.
      // Without this, the model sometimes tries to emit tool-call JSON as text
      // (e.g. {"productIds":[...]}) instead of a natural-language summary.
      messages.push({
        role: 'system',
        content: `CRITICAL INSTRUCTIONS FOR THIS RESPONSE:
- You have already executed all necessary tools above. Do NOT attempt any more tool calls.
- Do NOT output any JSON, code blocks, product IDs, or technical data in your response.
- Summarize the tool results in friendly, natural language only.
- If the tool returned products, list them by NAME and optionally price — never by raw ID.
- Ask the customer if they would like to add these items to their cart.`
      });

      const finalCompletion = await openai.chat.completions.create({
        model: AZURE_CONFIG.deploymentName,
        messages,
        max_completion_tokens: 1000
      });

      finalResponse = finalCompletion.choices[0]?.message?.content || 'I apologize, but I was unable to generate a response.';
      console.log('Final response after tool execution:', finalResponse);
    } else {
      // No tool calls, use the original response but ensure it's clean
      finalResponse = assistantMessage?.content || 'I apologize, but I was unable to generate a response.';
      console.log('Using original response (no tools):', finalResponse);
    }

    console.log(`Customer assistant response generated for ${clientIP}`);

    // Build the complete conversation history to return
    const updatedHistory = [
      ...conversationHistory.filter(msg => msg.role !== 'system'),
      {
        role: 'user',
        content: message
      },
      {
        role: 'assistant',
        content: finalResponse,
        // Include tool calls and their results in the history
        tool_calls: assistantMessage?.tool_calls,
        // Store the actual tool results for reference
        tool_results: assistantMessage?.tool_calls ? 
          await Promise.all(assistantMessage.tool_calls.map(async (tc) => {
            try {
              const result = JSON.parse(messages.find(m => 
                m.role === 'tool' && m.tool_call_id === tc.id
              )?.content || '{}');
              return {
                tool_name: tc.function.name,
                result: result
              };
            } catch (e) {
              return null;
            }
          })).then(results => results.filter(r => r !== null)) : []
      }
    ];

    res.json({
      response: finalResponse,
      usage: completion.usage,
      context: context,
      conversationHistory: updatedHistory,
      toolsUsed: assistantMessage?.tool_calls?.map(tc => tc.function.name) || [],
      cartOperations: cartOperations
    });

  } catch (error) {
    console.error('Customer assistant error:', error && error.message, error && error.status);
    res.status(500).json({
      error: 'Failed to process customer request'
    });
  }
});

/**
 * Secure Admin Assistant endpoint  
 * Handles admin chat with analytics and business intelligence
 */
app.post('/api/assistant/admin', async (req, res) => {
  try {
    if (!openai) {
      return res.status(500).json({
        error: 'Azure OpenAI client not properly configured'
      });
    }

    const { message, context = {} } = req.body;
    
    if (!message) {
      return res.status(400).json({
        error: 'Message is required'
      });
    }

    // Rate limiting and input caps run before this route (rateLimit, capInput).
    const clientIP = req.ip || req.connection.remoteAddress;
    console.log(`Admin assistant request from ${clientIP}: "${message.substring(0, 50)}..."`);

    const messages = [
      {
        role: 'system',
        content: `You are an AI assistant for grocery store administrators and managers. 
        
        Admin context:
        - Timestamp: ${new Date().toISOString()}
        
        You can help with:
        - Business analytics and reporting
        - Inventory management insights
        - Customer behavior analysis
        - Performance metrics
        - Administrative tasks
        
        Please provide data-driven insights and actionable recommendations.
        Focus on metrics, trends, and business optimization opportunities.`
      },
      {
        role: 'user',
        content: message
      }
    ];

    const completion = await openai.chat.completions.create({
      model: AZURE_CONFIG.deploymentName,
      messages,
      max_completion_tokens: 1000
    });

    console.log(`Admin assistant response generated for ${clientIP}`);

    res.json({
      response: completion.choices[0]?.message?.content || 'I apologize, but I was unable to generate a response.',
      usage: completion.usage,
      context: context
    });

  } catch (error) {
    console.error('Admin assistant error:', error && error.message, error && error.status);
    res.status(500).json({
      error: 'Failed to process admin request'
    });
  }
});


// Unknown API paths are a 404, not the SPA's index.html.
app.all('/api/*', (req, res) => res.status(404).json({ error: 'Not found' }));

// Serve React app for all non-API routes (catch-all for client-side routing)
// This must come AFTER all API routes to avoid catching them
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'build', 'index.html'));
});

// Error handling middleware
app.use((error, req, res, next) => {
  console.error('Unhandled error:', error && error.message, error && error.status);
  const status = error && Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? error.status : 500;
  res.status(status).json({
    error: status === 413 ? 'Request body too large' : status === 500 ? 'Internal server error' : 'Bad request'
  });
});

// Start server (only when run directly; tests require() the app)
if (require.main === module) app.listen(PORT, () => {
  console.log(`🚀 Chat backend server running on port ${PORT}`);
  console.log(`📍 Health check: http://localhost:${PORT}/health`);
  console.log(`🛒 Customer assistant: http://localhost:${PORT}/api/assistant/customer`);
  console.log(`👨‍💼 Admin assistant: http://localhost:${PORT}/api/assistant/admin`);
  
  // Log configuration (without sensitive data)
  console.log('\n🔧 Configuration:');
  console.log(`   Deployment: ${AZURE_CONFIG.deploymentName}`);
  console.log(`   Resource URL: ${openaiEnv('MODEL_URL') ? '[CONFIGURED]' : '[MISSING]'}`);
  console.log(`   Resource Name: ${openaiEnv('RESOURCE_NAME') ? '[CONFIGURED]' : '[MISSING]'}`);
  console.log(`   API Key: ${openaiEnv('MODEL_API_KEY') ? '[CONFIGURED]' : '[MISSING]'}`);
  console.log(`   API Version: ${AZURE_CONFIG.apiVersion}`);
  console.log(`   Client Status: ${openai ? '✅ Ready' : '❌ Failed'}`);
});

module.exports = app;
module.exports.limits = {
  sanitizeHistory, sanitizeContext, rateKey,
  MAX_MESSAGE_CHARS, MAX_HISTORY_ITEMS, MAX_HISTORY_ITEM_CHARS,
};
