// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

// Mock localStorage via vi.hoisted so it executes before hoisted ESM imports (Node 25 + jsdom)
vi.hoisted(() => {
  const localStorageStore = {};
  const mockStorage = {
    getItem: (key) => localStorageStore[key] || null,
    setItem: (key, value) => { localStorageStore[key] = String(value); },
    removeItem: (key) => { delete localStorageStore[key]; },
    clear: () => {
      for (const k in localStorageStore) delete localStorageStore[k];
    }
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockStorage,
    configurable: true,
    writable: true
  });
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', {
      value: mockStorage,
      configurable: true,
      writable: true
    });
  }
});

import GaudaiChat from './GaudaiChat';
import { useChatStore } from '../../store/chatStore';
import { callGemini } from '../../utils/apiClient';

vi.mock('../../utils/firebase', () => ({
  auth: { currentUser: { getIdToken: vi.fn().mockResolvedValue('mock-token') } },
  db: {}
}));

vi.mock('firebase/auth', () => ({
  getAuth: () => ({ currentUser: { getIdToken: vi.fn().mockResolvedValue('mock-token') } }),
  onAuthStateChanged: vi.fn(() => () => {}),
  signInWithEmailAndPassword: vi.fn(),
  signOut: vi.fn(),
  connectAuthEmulator: vi.fn()
}));

vi.mock('../../utils/apiClient', () => ({
  callGemini: vi.fn(),
  callGasProxy: vi.fn(),
  callUsersApi: vi.fn()
}));

describe('GaudaiChat UI & Input Interaction', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    useChatStore.getState().clearChat();
    useChatStore.setState({ isOpen: false });
    vi.resetAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('opens chat, accepts user text input, sends message via Enter, and renders AI response', async () => {
    vi.mocked(callGemini).mockResolvedValueOnce({
      success: true,
      data: {
        candidates: [{ content: { parts: [{ text: 'Hello! Today collection is 45L.' }] } }]
      }
    });

    render(<GaudaiChat />);

    // Open chat panel via FAB
    const fab = screen.getByRole('button', { name: /Open AI Assistant/i });
    fireEvent.click(fab);

    const textarea = screen.getByLabelText('Message Gaudai AI');
    expect(textarea.disabled).toBe(false);

    // Type message and submit with Enter
    fireEvent.change(textarea, { target: { value: 'How much milk today?' } });
    expect(textarea.value).toBe('How much milk today?');

    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false });

    await waitFor(() => {
      expect(screen.getByText('Hello! Today collection is 45L.')).toBeTruthy();
    });

    expect(callGemini).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe('');
    expect(textarea.disabled).toBe(false);
  });

  it('recovers cleanly from API error and keeps textarea enabled while excluding error messages from next AI history', async () => {
    vi.mocked(callGemini)
      .mockResolvedValueOnce({
        success: false,
        error: 'AI service is not configured: GEMINI_API_KEY is missing on the server.',
        code: 503
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          candidates: [{ content: { parts: [{ text: 'Recovered successfully' }] } }]
        }
      });

    render(<GaudaiChat />);
    fireEvent.click(screen.getByRole('button', { name: /Open AI Assistant/i }));

    const textarea = screen.getByLabelText('Message Gaudai AI');
    fireEvent.change(textarea, { target: { value: 'First message' } });
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false });

    await waitFor(() => {
      expect(screen.getByText(/GEMINI_API_KEY is missing/i)).toBeTruthy();
    });

    // Input must remain enabled after error
    expect(textarea.disabled).toBe(false);

    fireEvent.change(textarea, { target: { value: 'Second message' } });
    fireEvent.click(screen.getByTitle('Send message'));

    await waitFor(() => {
      expect(screen.getByText('Recovered successfully')).toBeTruthy();
    });

    // Verify error message was stripped from conversation history sent to Gemini
    const secondPayload = vi.mocked(callGemini).mock.calls[1][0];
    const serialized = JSON.stringify(secondPayload.contents);
    expect(serialized).not.toContain('GEMINI_API_KEY is missing');
    expect(secondPayload.contents[0].role).toBe('user');
  });
});
