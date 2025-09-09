// Updated voiceAgentClient.js
import {
    Room,
    RoomEvent,
    Track,
    RemoteAudioTrack,
    createLocalAudioTrack,
    DataPacket_Kind
} from "https://cdn.jsdelivr.net/npm/livekit-client@2.15.6/dist/livekit-client.esm.mjs";

class VoiceAgentClient {
    constructor() {
        this.room = null;
        this.audioTrack = null;
        this.isConnected = false;
        this.isRecording = false;
        this.identity = 'user_' + Math.random().toString(36).slice(2, 10);
        this.roomName = 'voice-agent-room';
        this.conversationMode = 'voice-to-voice';
        this.ttsEngine = 'groq';
        this.messageCount = 0;
        this.latencies = [];
        this.mediaRecorder = null;
        this.recordedChunks = [];
        this.userStream = null;
        this.audioPlayer = new Audio();

        this._tempVoiceMessageId = null;
        this._typingIndicatorId = null;

        this.initializeElements();
        this.bindEvents();
        this.autoResize();
    }

    initializeElements() {
        this.elements = {
            connectBtn: document.getElementById('connectBtn'),
            disconnectBtn: document.getElementById('disconnectBtn'),
            sendBtn: document.getElementById('sendBtn'),
            voiceBtn: document.getElementById('voiceBtn'),
            messageInput: document.getElementById('messageInput'),
            chatContainer: document.getElementById('chatContainer'),
            statusDot: document.getElementById('statusDot'),
            statusText: document.getElementById('statusText'),
            messageCount: document.getElementById('messageCount'),
            latency: document.getElementById('latency'),
            loadingOverlay: document.getElementById('loadingOverlay'),
            modeVoiceToVoice: document.getElementById('modeVoiceToVoice'),
            modeVoiceToText: document.getElementById('modeVoiceToText'),
            modeTextToVoice: document.getElementById('modeTextToVoice'),
            ttsSelect: document.getElementById('ttsEngineSelect')
        };

        if (this.elements.ttsSelect) {
            this.ttsEngine = this.elements.ttsSelect.value || this.ttsEngine;
            this.elements.ttsSelect.addEventListener('change', (e) => {
                this.ttsEngine = e.target.value;
                this.addMessage('system', `TTS engine set to: ${this.ttsEngine}`);
            });
        }
    }

    bindEvents() {
        const { connectBtn, disconnectBtn, sendBtn, messageInput, voiceBtn, modeVoiceToVoice, modeVoiceToText, modeTextToVoice } = this.elements;

        if (connectBtn) connectBtn.addEventListener('click', () => this.connect());
        if (disconnectBtn) disconnectBtn.addEventListener('click', () => this.disconnect());
        if (sendBtn) sendBtn.addEventListener('click', () => this.sendMessage());
        if (messageInput) messageInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) { 
                e.preventDefault(); 
                this.sendMessage(); 
            }
        });

        if (voiceBtn) {
            voiceBtn.addEventListener('mousedown', (e) => { e.preventDefault(); this.startRecording(); });
            voiceBtn.addEventListener('mouseup', () => this.stopRecording());
            voiceBtn.addEventListener('mouseleave', () => this.stopRecording());
            voiceBtn.addEventListener('touchstart', (e) => { e.preventDefault(); this.startRecording(); });
            voiceBtn.addEventListener('touchend', (e) => { e.preventDefault(); this.stopRecording(); });
        }

        if (modeVoiceToVoice) modeVoiceToVoice.addEventListener('click', () => this.setMode('voice-to-voice'));
        if (modeVoiceToText) modeVoiceToText.addEventListener('click', () => this.setMode('voice-to-text'));
        if (modeTextToVoice) modeTextToVoice.addEventListener('click', () => this.setMode('text-to-voice'));
    }

    autoResize() {
        const textarea = this.elements.messageInput;
        if (!textarea) return;
        textarea.addEventListener('input', () => {
            textarea.style.height = 'auto';
            textarea.style.height = Math.min(textarea.scrollHeight, 120) + 'px';
        });
    }

    async connect() {
        if (this.isConnected) return;
        try {
            this.setStatus('connecting', 'Connecting...');
            if (this.elements.loadingOverlay) this.elements.loadingOverlay.style.display = 'flex';

            const tokenResponse = await fetch('/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ 
                    room: this.roomName, 
                    identity: this.identity, 
                    ttl_seconds: 3600 
                })
            });

            if (!tokenResponse.ok) throw new Error(await tokenResponse.text());
            const tokenData = await tokenResponse.json();

            this.room = new Room({ adaptiveStream: true, dynacast: true });
            this.setupRoomHandlers();
            await this.room.connect(tokenData.url, tokenData.token);

            this.isConnected = true;
            this.setStatus('connected', 'Connected');
            this.updateControls(true);
            if (this.elements.loadingOverlay) this.elements.loadingOverlay.style.display = 'none';
            this.addMessage('system', 'Connected! You can chat via voice or text.');
            this.elements.messageInput?.focus();
        } catch (error) {
            console.error('Connection failed:', error);
            this.setStatus('disconnected', 'Connection failed');
            if (this.elements.loadingOverlay) this.elements.loadingOverlay.style.display = 'none';
            this.addMessage('system', `Connection failed: ${error.message}`);
        }
    }

    setupRoomHandlers() {
        if (!this.room) return;
        this.room.on(RoomEvent.TrackSubscribed, (track) => {
            if (track.kind === Track.Kind.Audio && track instanceof RemoteAudioTrack) {
                const audioElement = track.attach();
                audioElement.autoplay = true;
                audioElement.volume = 1.0;
            }
        });

        this.room.on(RoomEvent.DataReceived, (payload) => {
            try {
                const message = JSON.parse(new TextDecoder().decode(payload));
                this.handleAgentMessage(message);
            } catch (error) {
                console.error('Failed to parse agent message:', error);
            }
        });

        this.room.on(RoomEvent.ParticipantConnected, (participant) => {
            if (participant.identity && participant.identity.includes('agent')) {
                this.addMessage('system', 'Voice agent joined.');
            }
        });

        this.room.on(RoomEvent.Disconnected, () => this.handleDisconnection());
    }

    handleAgentMessage(message) {
        const { type, text, response_time_ms, audio_url } = message || {};
        switch (type) {
            case 'agent_thinking':
                this.addTypingIndicator();
                break;
            case 'agent_response_final':
                this.removeTypingIndicator();
                if (text) this.addMessage('assistant', text);
                if (audio_url) this.playAudio(audio_url);
                if (response_time_ms) this.recordLatency(response_time_ms);
                this.incrementMessageCount();
                break;
            case 'error':
                this.removeTypingIndicator();
                this.addMessage('system', `Error: ${text || "unknown"}`);
                break;
            case 'mode_changed':
                this.addMessage('system', message.message || `Mode changed to ${message.mode}`);
                break;
            default:
                console.log('Unknown message type:', type, message);
        }
    }

    async sendMessage() {
        const text = this.elements.messageInput?.value.trim();
        if (!text || !this.isConnected) return;

        this.elements.messageInput.value = '';
        this.elements.messageInput.style.height = 'auto';
        this.addMessage('user', text);
        this.incrementMessageCount();
        this.addTypingIndicator();

        try {
            const res = await fetch('/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    session_id: this.roomName,
                    user_id: this.identity,
                    user_message: text,
                    mode: this.conversationMode,
                    tts_engine: this.ttsEngine
                })
            });

            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            this.removeTypingIndicator();

            if (data.agent_response) this.addMessage('assistant', data.agent_response);
            if (data.audio_url) this.playAudio(data.audio_url);
            if (data.response_time_ms) this.recordLatency(data.response_time_ms);

            this.elements.messageInput?.focus();
        } catch (err) {
            this.removeTypingIndicator();
            console.error('Chat error:', err);
            this.addMessage('system', 'Error: backend unreachable or returned error');
        }
    }

    async startRecording() {
        if (!this.isConnected || this.isRecording) return;
        this.isRecording = true;
        this.recordedChunks = [];
        this.elements.voiceBtn.classList.add('recording');
        this.elements.voiceBtn.innerHTML = '<i class="fas fa-stop"></i>';

        try {
            this.userStream = await navigator.mediaDevices.getUserMedia({ 
                audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } 
            });

            const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') 
                ? 'audio/webm;codecs=opus' 
                : MediaRecorder.isTypeSupported('audio/webm') 
                    ? 'audio/webm' 
                    : 'audio/wav';
            
            this.mediaRecorder = new MediaRecorder(this.userStream, { mimeType });
            this.mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) this.recordedChunks.push(e.data); };
            this.mediaRecorder.start();

            this._tempVoiceMessageId = `temp_voice_${Date.now()}`;
            this._addTempMessage(this._tempVoiceMessageId, "Recording... (release to send)");
            this.addTypingIndicator();

        } catch (err) {
            console.error('Recording failed:', err);
            this.addMessage('system', 'Failed to start recording. Check microphone permissions.');
            await this.stopRecording();
        }
    }

    async stopRecording() {
        if (!this.isRecording) return;
        this.isRecording = false;
        this.elements.voiceBtn.classList.remove('recording');
        this.elements.voiceBtn.innerHTML = '<i class="fas fa-microphone"></i>';

        if (this.mediaRecorder && this.mediaRecorder.state !== "inactive") {
            await new Promise(resolve => { this.mediaRecorder.onstop = resolve; this.mediaRecorder.stop(); });
        }

        if (!this.recordedChunks.length) {
            this._removeTempMessage(this._tempVoiceMessageId);
            this.removeTypingIndicator();
            this.userStream?.getTracks().forEach(t => t.stop());
            this.userStream = null;
            return;
        }

        const blob = new Blob(this.recordedChunks, { type: this.recordedChunks[0].type || 'audio/webm' });

        try {
            const form = new FormData();
            form.append('audio', blob, 'voice.webm');
            form.append('session_id', this.roomName);
            form.append('user_id', this.identity);
            form.append('mode', this.conversationMode);
            form.append('tts_engine', this.ttsEngine);

            const res = await fetch('/transcribe', { method: 'POST', body: form });
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();

            if (data.transcript) this._updateTempMessage(this._tempVoiceMessageId, data.transcript);
            else this._updateTempMessage(this._tempVoiceMessageId, '[voice message]');

            if (data.agent_response) this.addMessage('assistant', data.agent_response);
            if (data.audio_url) this.playAudio(data.audio_url);
            if (data.response_time_ms) this.recordLatency(data.response_time_ms);

        } catch (err) {
            console.error('Transcription error:', err);
            this._updateTempMessage(this._tempVoiceMessageId, '[recording failed]');
            this.addMessage('system', 'Error: transcription/backend unreachable or returned error');
        } finally {
            this.removeTypingIndicator();
            this.userStream?.getTracks().forEach(t => t.stop());
            this.userStream = null;
            this.mediaRecorder = null;
            this.recordedChunks = [];
            this._tempVoiceMessageId = null;
        }
    }

    // Temp message helpers
    _addTempMessage(id, text) {
        const div = document.createElement('div');
        div.className = 'message user temp-message';
        div.id = id;
        div.innerHTML = `<div class="message-content">${this.escapeHtml(text)}</div>`;
        this.elements.chatContainer.appendChild(div);
        this.elements.chatContainer.scrollTop = this.elements.chatContainer.scrollHeight;
    }
    _updateTempMessage(id, newText) {
        const div = document.getElementById(id);
        if (div) div.querySelector('.message-content').innerHTML = this.escapeHtml(newText);
    }
    _removeTempMessage(id) {
        const div = document.getElementById(id);
        if (div) div.remove();
    }

    addTypingIndicator() {
        if (this._typingIndicatorId) return;
        const id = this._typingIndicatorId = 'typing-indicator';
        const div = document.createElement('div');
        div.id = id;
        div.className = 'message assistant typing';
        div.innerHTML = '<div class="message-content">Typing...</div>';
        this.elements.chatContainer.appendChild(div);
        this.elements.chatContainer.scrollTop = this.elements.chatContainer.scrollHeight;
    }
    removeTypingIndicator() {
        if (!this._typingIndicatorId) return;
        const div = document.getElementById(this._typingIndicatorId);
        if (div) div.remove();
        this._typingIndicatorId = null;
    }

    playAudio(url) {
        if (!url) return;
        const audioUrl = url.startsWith('http') ? url : `${window.location.origin}${url.startsWith('/') ? url : '/' + url}`;
        this.audioPlayer.src = audioUrl;
        this.audioPlayer.play().catch(err => {
            console.warn('Audio playback failed:', err);
            this.addMessage('system', 'Audio playback failed (autoplay blocked?). Click to play manually.');
        });
    }

    setMode(mode) {
        if (mode === this.conversationMode) return;
        this.conversationMode = mode;
        document.querySelectorAll('.mode-btn').forEach(btn => btn.classList.remove('active'));
        const btnMap = { 'voice-to-voice': this.elements.modeVoiceToVoice, 'voice-to-text': this.elements.modeVoiceToText, 'text-to-voice': this.elements.modeTextToVoice };
        if (btnMap[mode]) btnMap[mode].classList.add('active');
        this.addMessage('system', `Mode changed to: ${mode.replace('-', ' → ')}`);
    }

    addMessage(type, content, timestamp = new Date()) {
        const div = document.createElement('div');
        div.className = `message ${type}`;
        const inner = document.createElement('div');
        inner.className = 'message-content';
        inner.innerHTML = type === 'system' 
            ? `<i class="fas fa-info-circle mr-2"></i>${content}` 
            : `<div class="flex items-start gap-2"><i class="fas fa-${type === 'user' ? 'user' : 'robot'} mt-1"></i><div><div>${this.escapeHtml(content)}</div><div class="text-xs opacity-75 mt-1">${timestamp.toLocaleTimeString()}</div></div></div>`;
        div.appendChild(inner);
        this.elements.chatContainer.appendChild(div);
        this.elements.chatContainer.scrollTop = this.elements.chatContainer.scrollHeight;
    }

    escapeHtml(text) { const div = document.createElement('div'); div.textContent = text; return div.innerHTML; }
    incrementMessageCount() { this.messageCount++; if (this.elements.messageCount) this.elements.messageCount.textContent = this.messageCount; }
    recordLatency(latency) { this.latencies.push(latency); if(this.latencies.length>10)this.latencies.shift(); if(this.elements.latency){const avg=Math.round(this.latencies.reduce((a,b)=>a+b,0)/this.latencies.length); this.elements.latency.textContent=`${avg}ms`;}}
    async disconnect() { if(!this.isConnected) return; if(this.isRecording) await this.stopRecording(); this.room?.disconnect(); this.room=null; this.handleDisconnection(); }
    handleDisconnection() { this.isConnected=false; this.audioTrack=null; this.setStatus('disconnected','Disconnected'); this.updateControls(false); this.addMessage('system','Disconnected from voice agent'); }
    setStatus(status, text) { if (this.elements.statusDot) this.elements.statusDot.className = `status-dot status-${status}`; if (this.elements.statusText) this.elements.statusText.textContent = text; }
    updateControls(connected) {
        if (!this.elements) return;
        if (this.elements.connectBtn) this.elements.connectBtn.disabled = connected;
        if (this.elements.disconnectBtn) this.elements.disconnectBtn.disabled = !connected;
        if (this.elements.sendBtn) this.elements.sendBtn.disabled = !connected;
        if (this.elements.voiceBtn) this.elements.voiceBtn.disabled = !connected;
        if (this.elements.messageInput) this.elements.messageInput.disabled = !connected;
    }
}

document.addEventListener('DOMContentLoaded', () => { window.voiceAgent = new VoiceAgentClient(); });
