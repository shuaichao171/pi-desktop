import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AppState, Keyboard } from 'react-native';
import { ExpoSpeechRecognitionModule as speech, useSpeechRecognitionEvent, type ExpoSpeechRecognitionErrorCode } from 'expo-speech-recognition';
import { t, type MessageKey } from '../i18n';

type VoiceStatus = 'idle' | 'starting' | 'listening' | 'finishing';

const ERRORS: Partial<Record<ExpoSpeechRecognitionErrorCode, MessageKey>> = {
  'not-allowed': 'chat.voicePermission',
  'service-not-allowed': 'chat.voiceUnavailable',
  'language-not-supported': 'chat.voiceLanguageUnavailable',
  'no-speech': 'chat.voiceNoSpeech',
  'speech-timeout': 'chat.voiceNoSpeech',
};

export function useChatDictation(onText: (text: string) => void, onError: (error: string | null) => void, active = true) {
  const [status, setStatus] = useState<VoiceStatus>('idle');
  const [preview, setPreview] = useState('');
  const statusRef = useRef<VoiceStatus>('idle');
  const lifetime = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;

  const updateStatus = (next: VoiceStatus) => {
    statusRef.current = next;
    setStatus(next);
  };

  useSpeechRecognitionEvent('start', () => {
    if (statusRef.current === 'starting') updateStatus('listening');
  });
  useSpeechRecognitionEvent('result', ({ isFinal, results }) => {
    if (!activeRef.current || statusRef.current === 'idle') return;
    const text = results[0]?.transcript.trim();
    if (!text) return;
    setPreview(text);
    if (isFinal) onText(text);
  });
  useSpeechRecognitionEvent('error', ({ error }) => {
    if (statusRef.current === 'idle' || error === 'aborted') return;
    onError(t(ERRORS[error] ?? 'chat.voiceError'));
  });
  useSpeechRecognitionEvent('end', () => {
    if (statusRef.current === 'idle') return;
    setPreview('');
    updateStatus('idle');
  });

  const stop = () => {
    if (statusRef.current !== 'listening') return;
    updateStatus('finishing');
    speech.stop();
  };

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'background') return;
      if (statusRef.current === 'starting') {
        // Permission/native startup may finish after the app has left the
        // foreground. Invalidate that request before it can open the microphone.
        lifetime.current += 1;
        updateStatus('idle');
        setPreview('');
        speech.abort();
      } else {
        stop();
      }
    });
    return () => subscription.remove();
  }, []);

  useLayoutEffect(() => () => {
    lifetime.current += 1;
    if (statusRef.current === 'idle') return;
    statusRef.current = 'idle';
    speech.abort();
  }, []);

  useLayoutEffect(() => {
    if (active) return;
    // A hidden chat keeps its draft, but must release the microphone and reject
    // permission/results that arrive after navigating into the file browser.
    lifetime.current += 1;
    const wasActive = statusRef.current !== 'idle';
    updateStatus('idle');
    setPreview('');
    if (wasActive) speech.abort();
  }, [active]);

  const start = async () => {
    if (!activeRef.current || statusRef.current !== 'idle') return;
    const generation = lifetime.current;
    onError(null);
    Keyboard.dismiss();
    updateStatus('starting');
    try {
      if (!speech.isRecognitionAvailable()) throw new Error(t('chat.voiceUnavailable'));
      const permission = await speech.requestPermissionsAsync();
      if (generation !== lifetime.current) return;
      if (!permission.granted) throw new Error(t('chat.voicePermission'));
      const lang = Intl.DateTimeFormat().resolvedOptions().locale;
      speech.start({ lang, interimResults: true, addsPunctuation: true });
    } catch (error) {
      if (generation !== lifetime.current) return;
      onError(error instanceof Error ? error.message : t('chat.voiceError'));
      updateStatus('idle');
    }
  };

  return { status, preview, start, stop };
}
