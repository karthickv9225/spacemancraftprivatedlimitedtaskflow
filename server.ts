import 'dotenv/config';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { createServer as createViteServer } from 'vite';
import {
  initializeApp as initializeAdminApp,
  getApps as getAdminApps,
  getApp as getAdminApp,
  type App as AdminApp,
} from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface FirebaseClientConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
  [key: string]: unknown;
}

interface AuthedRequest extends Request {
  firebaseUser?: {
    uid: string;
    email?: string;
  };
}

function loadFirebaseConfig(): FirebaseClientConfig | null {
  try {
    const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, 'utf8')) as FirebaseClientConfig;
    }
  } catch (err) {
    console.warn('[TaskFlow] Could not read firebase-applet-config.json:', err);
  }
  return null;
}

const firebaseConfig = loadFirebaseConfig();

let adminApp: AdminApp | null = null;

if (firebaseConfig && firebaseConfig.projectId) {
  adminApp =
    getAdminApps().length > 0
      ? getAdminApp()
      : initializeAdminApp({ projectId: String(firebaseConfig.projectId) });
}

function getConfiguredGeminiKey(): string {
  const raw = String(process.env.GEMINI_API_KEY || '').trim();
  if (!raw || raw === 'MY_GEMINI_API_KEY') return '';
  return raw;
}

let cachedGenAiClient: GoogleGenAI | null = null;
let cachedGenAiKey = '';
let cachedAudioAiClient: GoogleGenAI | null = null;
let cachedAudioAiKey = '';

function getGenAiClient(): GoogleGenAI {
  const apiKey = getConfiguredGeminiKey();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY_MISSING');
  }
  if (!cachedGenAiClient || cachedGenAiKey !== apiKey) {
    cachedGenAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    cachedGenAiKey = apiKey;
  }
  return cachedGenAiClient;
}

// gemini-3.5-transcribe requires v1beta Interactions API
function getAudioGenAiClient(): GoogleGenAI {
  const apiKey = getConfiguredGeminiKey();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY_MISSING');
  }
  if (!cachedAudioAiClient || cachedAudioAiKey !== apiKey) {
    cachedAudioAiClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    cachedAudioAiKey = apiKey;
  }
  return cachedAudioAiClient;
}

function getGeminiErrorStatus(err: unknown): number {
  const e = err as { status?: unknown; statusCode?: unknown; code?: unknown; cause?: { statusCode?: unknown; status?: unknown } };
  return Number(e?.status || e?.statusCode || e?.cause?.statusCode || e?.cause?.status || e?.code || 0) || 0;
}

function isRateLimitError(err: unknown): boolean {
  const status = getGeminiErrorStatus(err);
  const msg = String(err instanceof Error ? err.message : err || '').toLowerCase();
  return status === 429 || msg.includes('429') || msg.includes('rate limit') || msg.includes('resource_exhausted');
}

function isTransientGeminiError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err || '').toLowerCase();
  const status = getGeminiErrorStatus(err);
  return (
    status === 503 ||
    msg.includes('503') ||
    msg.includes('service_unavailable') ||
    msg.includes('unavailable') ||
    msg.includes('high demand') ||
    msg.includes('overloaded')
  );
}

async function callWithGeminiRetry<T>(fn: () => Promise<T>, maxAttempts = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (isRateLimitError(err) || !isTransientGeminiError(err) || attempt === maxAttempts) {
        throw err;
      }
      const delayMs = 600 * attempt;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

async function requireFirebaseAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!adminApp) {
    res.status(503).json({ error: 'Firebase authentication verification is not configured on the server.' });
    return;
  }
  const authHeader = String(req.headers.authorization || '');
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  const idToken = match ? match[1].trim() : '';
  if (!idToken) {
    res.status(401).json({ error: 'Authentication required. Missing Bearer token.' });
    return;
  }

  try {
    const decoded = await getAdminAuth(adminApp).verifyIdToken(idToken);
    req.firebaseUser = {
      uid: decoded.uid,
      email: decoded.email,
    };
    next();
  } catch (_err) {
    res.status(401).json({ error: 'Invalid or expired Firebase authentication token.' });
  }
}

const ALLOWED_AUDIO_MIME_TYPES = new Set([
  'audio/webm',
  'audio/mp4',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/flac',
  'audio/aac',
]);

function normalizeMimeType(raw: unknown, fileName: unknown = ''): string {
  const base = String(raw || '')
    .split(';')[0]
    .trim()
    .toLowerCase();

  if (base === 'audio/mp3' || base === 'audio/mpeg' || base === 'audio/x-mpeg') return 'audio/mpeg';
  if (base === 'audio/wav' || base === 'audio/x-wav' || base === 'audio/wave' || base === 'audio/vnd.wave') {
    return 'audio/wav';
  }
  if (
    base === 'audio/m4a' ||
    base === 'audio/x-m4a' ||
    base === 'audio/mp4' ||
    base === 'audio/mp4a-latm' ||
    base === 'video/mp4'
  ) {
    return 'audio/mp4';
  }
  if (base === 'audio/aac' || base === 'audio/x-aac') return 'audio/aac';
  if (base === 'audio/webm' || base === 'video/webm') return 'audio/webm';
  if (base === 'audio/ogg' || base === 'audio/opus' || base === 'video/ogg') return 'audio/ogg';
  if (base === 'audio/flac' || base === 'audio/x-flac') return 'audio/flac';

  // Fallback by file extension when browser reports empty or generic MIME type
  const cleanName = String(fileName || '').trim().toLowerCase();
  if (cleanName.endsWith('.mp3')) return 'audio/mpeg';
  if (cleanName.endsWith('.wav')) return 'audio/wav';
  if (cleanName.endsWith('.m4a') || cleanName.endsWith('.mp4')) return 'audio/mp4';
  if (cleanName.endsWith('.aac')) return 'audio/aac';
  if (cleanName.endsWith('.webm')) return 'audio/webm';
  if (cleanName.endsWith('.ogg')) return 'audio/ogg';
  if (cleanName.endsWith('.flac')) return 'audio/flac';

  return base;
}

interface ParsedTranscriptSegment {
  speakerName: string;
  text: string;
}

function parseTranscriptSpeakerLines(rawText: string): {
  segments: ParsedTranscriptSegment[];
  detectedSpeakers: string[];
} {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const segments: ParsedTranscriptSegment[] = [];
  const speakerSet = new Set<string>();
  const speakerPrefixRe = /^(?:\[\d{1,2}:\d{2}(?::\d{2})?\]\s*)?([A-Za-z][A-Za-z0-9 ._-]{0,40}):\s+(.+)$/;

  for (const line of lines) {
    const match = speakerPrefixRe.exec(line);
    if (match) {
      const speakerName = match[1].trim().slice(0, 100);
      const text = match[2].trim().slice(0, 10000);
      if (text) {
        segments.push({ speakerName, text });
        speakerSet.add(speakerName);
      }
    } else if (segments.length > 0 && !line.includes(':')) {
      segments[segments.length - 1].text = `${segments[segments.length - 1].text} ${line}`.slice(0, 10000);
    } else {
      segments.push({ speakerName: 'Speaker 1', text: line.slice(0, 10000) });
      speakerSet.add('Speaker 1');
    }
  }

  return {
    segments: segments.slice(0, 300),
    detectedSpeakers: Array.from(speakerSet).slice(0, 30),
  };
}

function cleanStringList(input: unknown, fallback: string[], maxItems = 30, maxLen = 500): string[] {
  if (!Array.isArray(input)) return fallback;
  const cleaned = input
    .map((item) => String(item || '').trim().slice(0, maxLen))
    .filter((item) => item.length > 0)
    .slice(0, maxItems);
  return cleaned.length > 0 ? cleaned : fallback;
}

function parseJsonResponseText(raw: string): Record<string, unknown> {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned) as Record<string, unknown>;
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.set('trust proxy', 1);
  app.use(
    helmet({
      contentSecurityPolicy: false,
      frameguard: false,
    }),
  );
  app.use(cors());

  // Audio transcription via Gemini Speech-to-Text (gemini-3.5-transcribe on v1beta Interactions API)
  app.post(
    '/api/meetings/transcribe',
    express.json({ limit: '36mb' }),
    requireFirebaseAuth,
    async (req: AuthedRequest, res: Response) => {
      const apiKey = getConfiguredGeminiKey();
      if (!apiKey) {
        res.status(503).json({
          error:
            'Speech-to-text requires GEMINI_API_KEY to be configured in server secrets (Settings -> Secrets).',
        });
        return;
      }

      const rawBase64 = typeof req.body?.audioBase64 === 'string' ? req.body.audioBase64.trim() : '';
      const audioBase64 = rawBase64.replace(/^data:[^;]+;base64,/i, '');
      const fileName = typeof req.body?.fileName === 'string' ? req.body.fileName.trim().slice(0, 180) : '';
      const cleanMime = normalizeMimeType(req.body?.mimeType, fileName);
      const rawDuration = Number(req.body?.durationSec);
      const durationSec = Number.isFinite(rawDuration)
        ? Math.max(0, Math.min(7200, Math.round(rawDuration)))
        : 0;
      const includeSpeakers = req.body?.includeSpeakers !== false;
      const participantHints = Array.isArray(req.body?.participants)
        ? (req.body.participants as unknown[])
            .map((p) => String(p || '').trim().slice(0, 80))
            .filter(Boolean)
            .slice(0, 30)
        : [];

      if (!audioBase64 || audioBase64.length > 34 * 1024 * 1024) {
        res.status(400).json({ error: 'A valid audio file or recording (under 25 MB) is required.' });
        return;
      }
      if (!ALLOWED_AUDIO_MIME_TYPES.has(cleanMime)) {
        res.status(400).json({
          error: `Unsupported audio format (${cleanMime || 'unknown'}). Please upload MP3, WAV, M4A, or WebM audio.`,
        });
        return;
      }

      const promptParts = [
        'Transcribe the spoken meeting audio verbatim and accurately (works for a single speaker or multiple speakers).',
      ];
      if (includeSpeakers) {
        promptParts.push(
          'When speakers or speaker turns are distinguishable, start each turn on a new line labeled "Speaker 1:", "Speaker 2:", etc. If only one person speaks, label their speech as "Speaker 1:" (or their name if clearly introduced). If a speaker clearly introduces themselves or is addressed by name, you may use their name instead.',
        );
        if (participantHints.length > 0) {
          promptParts.push(`Known meeting participants (use only if clearly identifiable in audio): ${participantHints.join(', ')}.`);
        }
      }
      promptParts.push(
        'Do not add commentary or invent dialogue. If there is only silence or background noise with no discernible speech, return an empty string.',
      );

      try {
        const audioAi = getAudioGenAiClient();
        const interaction = await callWithGeminiRetry(() =>
          audioAi.interactions.create({
            model: 'gemini-3.5-transcribe',
            input: [
              {
                type: 'audio',
                data: audioBase64,
                mime_type: cleanMime,
              },
              {
                type: 'text',
                text: promptParts.join(' '),
              },
            ],
            store: false,
          }),
        );

        const rawModelText = String((interaction as { output_text?: string }).output_text || '')
          .trim()
          .slice(0, 12000);
        const silenceOnlyRe =
          /^[\s[\]().,\-_]*(silence|no speech|no speech detected|no audible speech|no spoken words|nothing spoken|inaudible|background noise|noise only|music only|none|empty|blank)[\s[\]().,\-_]*$/i;
        const rawText = silenceOnlyRe.test(rawModelText) ? '' : rawModelText;
        const recordedAt = new Date().toISOString();

        if (!rawText) {
          res.json({
            ok: true,
            saved: false,
            sessionOnly: true,
            emptySpeech: true,
            text: '',
            segments: [],
            detectedSpeakers: [],
            recordedAt,
            durationSec,
            mimeType: cleanMime,
            source: 'gemini-3.5-transcribe',
          });
          return;
        }

        let finalText = rawText;
        let finalParsed = parseTranscriptSpeakerLines(rawText);

        // Best-effort speaker identification & turn separation using Gemini multimodal audio
        if (includeSpeakers) {
          try {
            const ai = getGenAiClient();
            const hintsLine =
              participantHints.length > 0
                ? `Known participant names (use only if clearly spoken/introduced in audio): ${participantHints.join(', ')}. `
                : '';
            const singleParticipantFallback =
              participantHints.length === 1 ? `"${participantHints[0]}" or "Speaker 1"` : '"Speaker 1"';
            const diarizedInteraction = await ai.interactions.create({
              model: 'gemini-3.5-flash-lite',
              input: [
                {
                  type: 'audio',
                  data: audioBase64,
                  mime_type: cleanMime,
                },
                {
                  type: 'text',
                  text:
                    `Split this meeting audio into chronological speaker turns using the verbatim transcript below as reference. ` +
                    hintsLine +
                    `If only one speaker is present, keep all spoken words accurately under ${singleParticipantFallback}. ` +
                    `If multiple speakers are present, label distinct voices as "Speaker 1", "Speaker 2", etc. (or use their name if clearly introduced/addressed in the audio). Preserve all spoken words accurately without omitting or inventing content.\n\nVerbatim reference transcript:\n${rawText}`,
                },
              ],
              response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: {
                  type: 'object',
                  properties: {
                    segments: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          speakerName: { type: 'string' },
                          text: { type: 'string' },
                        },
                        required: ['speakerName', 'text'],
                      },
                    },
                  },
                  required: ['segments'],
                },
              },
              store: false,
            });

            const parsedDiarized = parseJsonResponseText(
              String((diarizedInteraction as { output_text?: string }).output_text || '{}'),
            );
            const diarizedSegments = Array.isArray(parsedDiarized.segments)
              ? parsedDiarized.segments
                  .map((seg: unknown) => {
                    const row = (seg && typeof seg === 'object' ? seg : {}) as Record<string, unknown>;
                    const speakerName = String(row.speakerName || 'Speaker 1').trim().slice(0, 100) || 'Speaker 1';
                    const segText = String(row.text || '').trim().slice(0, 10000);
                    return segText ? { speakerName, text: segText } : null;
                  })
                  .filter((s): s is ParsedTranscriptSegment => Boolean(s))
                  .slice(0, 300)
              : [];

            if (diarizedSegments.length > 0) {
              const joined = diarizedSegments
                .map((s) => `${s.speakerName}: ${s.text}`)
                .join('\n')
                .slice(0, 12000);
              const detected = Array.from(new Set(diarizedSegments.map((s) => s.speakerName))).slice(0, 30);
              finalText = joined;
              finalParsed = {
                segments: diarizedSegments,
                detectedSpeakers: detected,
              };
            }
          } catch (diarizeErr) {
            console.warn('[TaskFlow] Optional speaker diarization fallback to ASR transcript:', diarizeErr);
          }
        }

        res.json({
          ok: true,
          saved: false,
          sessionOnly: true,
          emptySpeech: false,
          text: finalText,
          segments: finalParsed.segments,
          detectedSpeakers: finalParsed.detectedSpeakers,
          recordedAt,
          durationSec,
          mimeType: cleanMime,
          source: 'gemini-3.5-transcribe',
        });
      } catch (err) {
        console.error('[TaskFlow] Audio transcription failed:', err);
        const msg = err instanceof Error ? err.message : 'Transcription failed.';
        if (msg === 'GEMINI_API_KEY_MISSING') {
          res.status(503).json({
            error:
              'Speech-to-text requires GEMINI_API_KEY to be configured in server secrets (Settings -> Secrets).',
          });
          return;
        }
        res.status(502).json({
          error: 'Could not transcribe meeting audio via Gemini Speech-to-Text. Check audio format/size and try again.',
        });
      }
    },
  );

  app.use(express.json({ limit: '2mb' }));

  // AI MoM generation via Gemini (gemini-4-hydrogen via Interactions API)
  app.post('/api/meetings/generate-mom', requireFirebaseAuth, async (req: AuthedRequest, res: Response) => {
    const apiKey = getConfiguredGeminiKey();
    if (!apiKey) {
      res.status(503).json({
        error:
          'AI MoM generation requires GEMINI_API_KEY to be configured in server secrets (Settings -> Secrets).',
      });
      return;
    }

    const uid = req.firebaseUser?.uid || '';
    const meetingId = String(req.body?.meetingId || '').trim().slice(0, 128);
    const title = String(req.body?.title || '').trim().slice(0, 160) || 'Untitled Meeting';
    const agenda = String(req.body?.agenda || '').trim().slice(0, 4000);
    const meetingDate = String(req.body?.meetingDate || '').trim().slice(0, 30);
    const startTime = String(req.body?.startTime || '').trim().slice(0, 20);
    const durationLabel = String(req.body?.durationLabel || '').trim().slice(0, 40);
    const organizerName = String(req.body?.organizerName || '').trim().slice(0, 100);
    const meetingType = req.body?.meetingType === 'In-person' ? 'In-person' : 'Online';
    const rawParticipants: unknown[] = Array.isArray(req.body?.participants)
      ? (req.body.participants as unknown[])
      : [];
    const participants: string[] = rawParticipants
      .map((p: unknown) => String(p || '').trim().slice(0, 100))
      .filter((p) => p.length > 0)
      .slice(0, 50);

    const rawTranscriptText =
      typeof req.body?.transcriptText === 'string' ? req.body.transcriptText.trim().slice(0, 24000) : '';

    const rawSegments: unknown[] = Array.isArray(req.body?.transcriptSegments)
      ? (req.body.transcriptSegments as unknown[])
      : [];
    const validSegments = rawSegments
      .slice(0, 300)
      .map((seg: unknown) => {
        const s = (seg && typeof seg === 'object' ? seg : {}) as Record<string, unknown>;
        return {
          speakerName: String(s.speakerName || 'Participant').trim().slice(0, 100),
          text: String(s.text || '').trim().slice(0, 10000),
          recordedAt: String(s.recordedAt || '').trim().slice(0, 40),
        };
      })
      .filter((seg) => seg.text.length > 0);

    const transcriptBlock = rawTranscriptText
      ? rawTranscriptText
      : validSegments
          .map(
            (seg, idx) =>
              `[${idx + 1}] ${seg.speakerName}${seg.recordedAt ? ` (${seg.recordedAt})` : ''}: ${seg.text}`,
          )
          .join('\n');

    const combinedText = rawTranscriptText || validSegments.map((s) => s.text).join(' ').trim();
    const wordCount = combinedText ? combinedText.split(/\s+/).filter(Boolean).length : 0;

    if (!transcriptBlock || wordCount === 0) {
      res.json({
        ok: false,
        reason: 'unavailable',
        message:
          'Minutes of Meeting (MoM) cannot be generated because the meeting transcript is empty.',
      });
      return;
    }

    const promptText = [
      'Generate structured Minutes of Meeting (MoM) STRICTLY from the meeting transcript below.',
      '',
      'CRITICAL GROUNDING RULES:',
      '1. Use ONLY information explicitly spoken in the transcript below and the provided meeting metadata. Meetings may involve one speaker or multiple speakers—always extract full MoM from whatever was spoken.',
      '2. NEVER invent, guess, or fabricate discussion points, decisions, action items, responsible persons, deadlines, or a next meeting date.',
      '3. Clearly distinguish confirmed DECISIONS (importantDecisions) from non-binding SUGGESTIONS/ideas (suggestions).',
      '4. If a topic category was NOT discussed in the transcript, return ["Not discussed"] for list fields (or "Not discussed" for nextMeetingDate, or [] for actionItems).',
      '5. For actionItems, extract each specific committed task, its responsiblePerson ("Not discussed" if no one was assigned in the transcript), and its deadline ("Not discussed" if no deadline was mentioned).',
      '6. Include all explicitly mentioned deadlines in the deadlines array (or ["Not discussed"] if none were mentioned).',
      '7. If speakers are named or clearly identifiable in the transcript (or listed in Participants), include them cleanly in participantsDetected; if agenda was stated in the transcript and no agenda metadata was given, extract extractedAgenda.',
      '8. Keep the language simple, concise, and professional.',
      '',
      `Meeting Title: ${title}`,
      `Date & Time: ${meetingDate || 'Not specified'} ${startTime || ''}`.trim(),
      `Duration: ${durationLabel || 'Not recorded'}`,
      `Organizer: ${organizerName || 'Not specified'}`,
      `Meeting Type: ${meetingType}`,
      `Participants: ${participants.length > 0 ? participants.join(', ') : 'Not listed'}`,
      `Agenda: ${agenda || 'Not discussed'}`,
      '',
      'RECORDED TRANSCRIPT:',
      transcriptBlock,
    ].join('\n');

    const momJsonSchema = {
      type: 'object',
      properties: {
        extractedAgenda: { type: 'string' },
        participantsDetected: {
          type: 'array',
          items: { type: 'string' },
        },
        keyDiscussionPoints: {
          type: 'array',
          items: { type: 'string' },
        },
        importantDecisions: {
          type: 'array',
          items: { type: 'string' },
        },
        suggestions: {
          type: 'array',
          items: { type: 'string' },
        },
        actionItems: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              item: { type: 'string' },
              responsiblePerson: { type: 'string' },
              deadline: { type: 'string' },
            },
            required: ['item', 'responsiblePerson', 'deadline'],
          },
        },
        deadlines: {
          type: 'array',
          items: { type: 'string' },
        },
        nextMeetingDate: { type: 'string' },
        meetingSummary: { type: 'string' },
      },
      required: [
        'extractedAgenda',
        'participantsDetected',
        'keyDiscussionPoints',
        'importantDecisions',
        'suggestions',
        'actionItems',
        'deadlines',
        'nextMeetingDate',
        'meetingSummary',
      ],
    };

    try {
      const ai = getGenAiClient();
      const runMomModel = (modelName: string) =>
        ai.interactions.create({
          model: modelName,
          input: promptText,
          system_instruction:
            'You are a factual corporate meeting secretary for Space Man Craft. Extract accurate Minutes of Meeting strictly grounded in the provided transcript. Never fabricate details not present in the transcript.',
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: momJsonSchema,
          },
          store: false,
        });

      let interaction;
      try {
        interaction = await callWithGeminiRetry(() => runMomModel('gemini-4-hydrogen'), 2);
      } catch (primaryErr) {
        if (isRateLimitError(primaryErr) || isTransientGeminiError(primaryErr)) {
          console.warn('[TaskFlow] gemini-4-hydrogen unavailable/rate-limited; switching to gemini-3.5-flash-lite');
          interaction = await callWithGeminiRetry(() => runMomModel('gemini-3.5-flash-lite'), 2);
        } else {
          throw primaryErr;
        }
      }

      const rawJson = String((interaction as { output_text?: string }).output_text || '').trim();
      const parsed = parseJsonResponseText(rawJson);

      const actionItems = Array.isArray(parsed.actionItems)
        ? parsed.actionItems
            .map((a: unknown) => {
              const row = (a && typeof a === 'object' ? a : {}) as Record<string, unknown>;
              const item = String(row.item || '').trim().slice(0, 500);
              if (!item || item.toLowerCase() === 'not discussed') return null;
              return {
                item,
                responsiblePerson: String(row.responsiblePerson || '').trim().slice(0, 120) || 'Not discussed',
                deadline: String(row.deadline || '').trim().slice(0, 120) || 'Not discussed',
              };
            })
            .filter((x): x is { item: string; responsiblePerson: string; deadline: string } => Boolean(x))
            .slice(0, 50)
        : [];

      const detectedList = cleanStringList(parsed.participantsDetected, [], 50, 100).filter(
        (p) => p.toLowerCase() !== 'not listed' && p.toLowerCase() !== 'not discussed',
      );
      const mergedParticipants = Array.from(new Set([...participants, ...detectedList])).slice(0, 50);

      const extractedAgenda = String(parsed.extractedAgenda || '').trim().slice(0, 4000);
      const resolvedAgenda =
        agenda || (extractedAgenda && extractedAgenda.toLowerCase() !== 'not discussed' ? extractedAgenda : 'Not discussed');

      const baseDateTime = `${meetingDate || 'Not specified'}${startTime ? ' at ' + startTime : ''}`;
      const formattedDateTime = durationLabel
        ? `${baseDateTime} (${durationLabel})`.slice(0, 120)
        : baseDateTime.slice(0, 120);

      const momPayload = {
        meetingId,
        meetingTitle: title,
        meetingDateTime: formattedDateTime,
        participants: mergedParticipants.length > 0 ? mergedParticipants : ['Not listed'],
        agenda: resolvedAgenda,
        keyDiscussionPoints: cleanStringList(parsed.keyDiscussionPoints, ['Not discussed'], 50, 500),
        importantDecisions: cleanStringList(parsed.importantDecisions, ['Not discussed'], 50, 500),
        suggestions: cleanStringList(parsed.suggestions, ['Not discussed'], 50, 500),
        actionItems,
        deadlines: cleanStringList(parsed.deadlines, ['Not discussed'], 50, 500),
        nextMeetingDate: String(parsed.nextMeetingDate || '').trim().slice(0, 200) || 'Not discussed',
        meetingSummary:
          String(parsed.meetingSummary || '').trim().slice(0, 4000) ||
          'Summary generated from recorded meeting transcript.',
        transcriptWordCount: wordCount,
        generatedByUid: uid,
        generatedAt: new Date().toISOString(),
        sessionOnly: true,
      };

      res.json({ ok: true, sessionOnly: true, mom: momPayload });
    } catch (err) {
      console.error('[TaskFlow] MoM generation failed:', err);
      const rawMsg = err instanceof Error ? err.message : 'MoM generation failed.';
      const safeErrMsg =
        rawMsg === 'GEMINI_API_KEY_MISSING'
          ? 'AI MoM generation requires GEMINI_API_KEY to be configured in server secrets (Settings -> Secrets).'
          : 'Could not generate Minutes of Meeting from the transcript. Please try regenerating.';

      res.status(rawMsg === 'GEMINI_API_KEY_MISSING' ? 503 : 502).json({
        error: safeErrMsg,
      });
    }
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      provider: 'firebase',
      firebaseConfigured: Boolean(firebaseConfig && firebaseConfig.projectId),
      projectId: firebaseConfig ? firebaseConfig.projectId : null,
      geminiConfigured: Boolean(getConfiguredGeminiKey()),
      meetingStorageMode: 'firestore-client-sync',
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'mpa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[TaskFlow] Firebase-backed server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('[TaskFlow] Failed to start server:', err);
  process.exit(1);
});
