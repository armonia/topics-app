import { useState, useRef, useCallback, useEffect } from 'react';
import { useT } from '../../hooks/useT';
import { usePaneHold } from '../../state/pane/residency/holds';
import { uploadApi } from '../../lib/api';
import {
  transcribeAudio,
  pickRecorderMimeType,
  extForMime,
  micErrorMessage,
  MIN_VOICE_BLOB_BYTES,
  messaggioNotaVuota,
  segnalaNotaVuota,
  SPEECH_AUDIO_CONSTRAINTS,
  SPEECH_BITS_PER_SECOND,
  fetchSttCapabilities,
} from '../../lib/stt';
import { ascoltaLivello, messaggioTrascrittoVuoto, type SondaLivello } from '../../lib/livello-audio';

interface Take {
  recorder: MediaRecorder;
  stream: MediaStream;
  /** Misura il segnale mentre si registra: serve solo se il trascritto torna vuoto. */
  probe: SondaLivello | null;
  chunks: Blob[];
  sessionKey: string;
}

/** Closes a recording nobody will send. */
function release(take: Take): void {
  take.recorder.ondataavailable = null;
  take.recorder.onstop = null;
  if (take.recorder.state !== 'inactive') take.recorder.stop();
  take.probe?.chiudi();
  take.stream.getTracks().forEach(track => track.stop());
}

export function useVoiceRecording(
  sendMessage: (sessionKey: string, content: string) => Promise<boolean>,
  sessionKey: string,
  // Reserved for callers that gate recording on stream state; not used internally.
  _currentStreaming: boolean,
  /**
   * L'UNICA uscita d'errore del hook: registrazione che non parte E invio che
   * fallisce. Il messaggio arriva già completo — il chiamante lo mostra e basta,
   * senza aggiungere un prefisso, perché i due casi non sono la stessa frase.
   *
   * Serve perché questo era l'UNICO upload dell'app che non diceva niente: un
   * `console.error` e quaranta secondi di dettatura — una spec, un ragionamento
   * lungo — spariti senza una bolla, senza un errore, senza modo di riprovare. Il
   * fratello che carica i file (`ChatPane.tsx:556`) fa un toast; qui non c'era.
   * L'altra metà usava invece `alert()`, che in una WKWebView BLOCCA il thread
   * della webview: un microfono negato congelava chat, terminali e pane accanto
   * finché non chiudevi il dialog a mano.
   */
  onError?: (message: string) => void,
) {
  const [isRecording, setIsRecording] = useState(false);
  const [recordingTime, setRecordingTime] = useState(0);
  const [uploading, setUploading] = useState(false);
  // The audio lives only here: an unmount would drop it.
  usePaneHold(isRecording || uploading);
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // One recording, everything it holds. `sessionKey` is the session it STARTED
  // on: ChatPane persists across topic switches, and a note recorded on A and
  // stopped on B was delivered into B's history.
  const takeRef = useRef<Take | null>(null);
  const openingRef = useRef<Promise<boolean> | null>(null);
  // Bumped by every cancel: a microphone that answers afterwards is closed at once.
  const generationRef = useRef(0);

  const onErrorRef = useRef(onError);
  useEffect(() => { onErrorRef.current = onError; }, [onError]);
  // Same shape as `onErrorRef`: the recorder callbacks live outside the render
  // and still have to speak the language the person chose.
  const tr = useT();
  const trRef = useRef(tr);
  trRef.current = tr;

  const clearTimer = useCallback(() => {
    if (recordingTimerRef.current) { clearInterval(recordingTimerRef.current); recordingTimerRef.current = null; }
  }, []);

  /** Closes the microphone and throws the audio away: nothing is sent. */
  const cancelRecording = useCallback(() => {
    generationRef.current += 1;
    openingRef.current = null;
    const take = takeRef.current;
    takeRef.current = null;
    if (take) release(take);
    clearTimer();
    setIsRecording(false);
    setRecordingTime(0);
  }, [clearTimer]);

  /** Resolves false when the microphone did not open, or was cancelled while opening. */
  const startRecording = useCallback((): Promise<boolean> => {
    if (takeRef.current) return Promise.resolve(true);
    if (openingRef.current) return openingRef.current;
    const generation = generationRef.current;
    const opening = (async () => {
      let stream: MediaStream | null = null;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: SPEECH_AUDIO_CONSTRAINTS });
        if (generation !== generationRef.current) {
          stream.getTracks().forEach(track => track.stop());
          return false;
        }
        const mimeType = pickRecorderMimeType();
        const recorder = new MediaRecorder(stream, {
          ...(mimeType ? { mimeType } : {}),
          audioBitsPerSecond: SPEECH_BITS_PER_SECOND,
        });
        const take: Take = { recorder, stream, probe: ascoltaLivello(stream), chunks: [], sessionKey };
        recorder.ondataavailable = (e) => { if (e.data.size > 0) take.chunks.push(e.data); };
        recorder.start(100);
        takeRef.current = take;
        // A call coming in takes the microphone: the track ends, or on a phone
        // goes mute. A desktop's mute key is not an interruption.
        const interrupted = () => {
          if (takeRef.current !== take) return;
          cancelRecording();
          onErrorRef.current?.(trRef.current('chat.recording.interrupted'));
        };
        const phone = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
        for (const track of stream.getAudioTracks()) {
          track.addEventListener('ended', interrupted);
          if (phone) track.addEventListener('mute', interrupted);
        }
        setIsRecording(true);
        setRecordingTime(0);
        recordingTimerRef.current = setInterval(() => setRecordingTime(t => t + 1), 1000);
        return true;
      } catch (err) {
        console.error('Failed to start recording:', err);
        stream?.getTracks().forEach(track => track.stop());
        onErrorRef.current?.(micErrorMessage(err, trRef.current));
        return false;
      } finally {
        if (generation === generationRef.current) openingRef.current = null;
      }
    })();
    openingRef.current = opening;
    return opening;
  }, [sessionKey, cancelRecording]);

  const stopRecording = useCallback(async (): Promise<void> => {
    const take = takeRef.current;
    // Still opening: there is nothing to send, only a microphone to close.
    if (!take) { cancelRecording(); return; }
    takeRef.current = null;
    clearTimer();
    setIsRecording(false);
    setRecordingTime(0);
    // Already on: the pane stays held while the recorder flushes its last piece.
    setUploading(true);
    return new Promise((resolve) => {
      const { recorder } = take;
      const finish = async () => {
        // La sonda si chiude col microfono: il picco che ha raccolto resta
        // leggibile dopo, ed e' quello che serve al messaggio.
        take.probe?.chiudi();
        take.stream.getTracks().forEach(track => track.stop());
        const mimeType = recorder.mimeType || 'audio/webm';
        const ext = extForMime(mimeType);
        const blob = new Blob(take.chunks, { type: mimeType });
        const file = new File([blob], `voice-${Date.now()}.${ext}`, { type: mimeType });
        // Silence is not a message: drop an empty/header-only capture instead of
        // uploading it and sending a `[Voice message: …]` bubble for it.
        if (take.chunks.length === 0 || blob.size < MIN_VOICE_BLOB_BYTES) {
          console.warn(`[voice] discarded empty recording (${blob.size}B) — nothing sent`);
          // E lo DICE. Questo ramo era muto, e su un telefono non c'è nessuna
          // console dove leggere il `console.warn`: premevi, parlavi, mollavi, e
          // non compariva niente. Indistinguibile da una app rotta, che è il
          // motivo per cui la nota vocale "non funziona" senza una diagnosi.
          // Il numero serve: dice se il microfono non ha aperto affatto (0
          // spezzoni) o se ha prodotto solo l'intestazione del contenitore.
          onErrorRef.current?.(messaggioNotaVuota(take.chunks.length, blob.size, mimeType, trRef.current));
          segnalaNotaVuota(take.chunks.length, blob.size, mimeType, 'nota-vocale');
          setUploading(false);
          resolve();
          return;
        }
        try {
          // Caricamento e trascrizione IN PARALLELO: sono due viaggi indipendenti
          // e in serie raddoppiavano l'attesa fra «stop» e la bolla in chat.
          //
          // La trascrizione è il punto della faccenda: un agente da terminale —
          // Claude Code, Codex — NON sente l'audio. Fin qui la nota vocale gli
          // arrivava come `[Voice message: /…/voice-173…webm]`, cioè un percorso a
          // un file che nessun modello può aprire: l'agente rispondeva al nulla, o
          // provava a leggerlo come testo. Il messaggio è quello che hai DETTO; il
          // marcatore col file resta in coda perché la bolla mantenga il suo
          // lettore audio (MessageContent lo riconosce e lo stacca dal testo).
          // Il MOTIVO per cui la trascrizione è saltata non deve restare nella
          // console: è l'unica riga che distingue "chiave scaduta" da "il file
          // che ho registrato non si decodifica", e su un telefono nessuno la
          // legge. Viene raccolto qui e mostrato insieme all'avviso.
          let failure = '';
          const [upload, transcription] = await Promise.all([
            uploadApi.uploadFile(file),
            (await fetchSttCapabilities()).available
              ? transcribeAudio(blob, { filename: file.name }).catch((err: unknown) => {
                  console.error('[voice] transcription failed:', err);
                  failure = err instanceof Error ? err.message : String(err);
                  return null;
                })
              : Promise.resolve(null),
          ]);
          const spoken = transcription?.transcript.trim() ?? '';
          const marker = `[Voice message: ${upload.path}]`;
          if (!spoken) {
            // DUE VUOTI DIVERSI, e prima avevano la stessa frase. Se la
            // trascrizione ha RISPOSTO ed era vuota, il motore ha funzionato e
            // il problema sta a monte: lo dice la sonda, che ha misurato il
            // segnale prima della codifica. Se invece non ha risposto affatto,
            // la notizia e' che l'agente riceve un file che non sa ascoltare.
            onErrorRef.current?.(
              transcription
                ? messaggioTrascrittoVuoto({
                    sonda: take.probe,
                    provider: transcription.provider,
                    durataMs: transcription.durationMs,
                  })
                : trRef.current(failure ? 'voice.noTranscriptBecause' : 'voice.noTranscript', { reason: failure ?? '' }),
            );
          }
          // Deliver to the session the recording STARTED on, not whatever
          // topic is active at stop time (see `takeRef` above).
          await sendMessage(take.sessionKey, spoken ? `${spoken}\n\n${marker}` : marker);
        } catch (err) {
          console.error('Voice upload failed:', err);
          onErrorRef.current?.(trRef.current('voice.uploadFailed', { reason: err instanceof Error ? err.message : trRef.current('stt.unknownError') }));
        }
        finally { setUploading(false); }
        resolve();
      };
      recorder.onstop = () => { void finish(); };
      if (recorder.state === 'inactive') void finish();
      else recorder.stop();
    });
  }, [sendMessage, clearTimer, cancelRecording]);

  useEffect(() => {
    return () => {
      generationRef.current += 1;
      clearTimer();
      if (takeRef.current) release(takeRef.current);
      takeRef.current = null;
    };
  }, [clearTimer]);

  const formatRecordingTime = (seconds: number): string => {
    const m = Math.floor(seconds / 60); const s = seconds % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  };

  return { isRecording, recordingTime, voiceUploading: uploading, startRecording, stopRecording, cancelRecording, formatRecordingTime };
}
