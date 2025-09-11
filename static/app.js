class VoiceAgentClient {
    constructor() {
        if (window.voiceAgentInstance) return window.voiceAgentInstance; // singleton
        window.voiceAgentInstance = this;

        this.isRecording = false;
        this.identity = 'user_' + Math.random().toString(36).slice(2, 10);
        this.sessionId = 'default_session';
        this.conversationMode = 'voice-to-voice';
        this.ttsEngine = 'groq';
        this.voice = 'Arista-PlayAI';
        this.messageCount = 0;
        this.latencies = [];
        this.mediaRecorder = null;
        this.recordedChunks = [];
        this.userStream = null;
        this.audioPlayer = new Audio();

        this._tempVoiceMessageId = null;
        this._typingIndicatorId = null;
        this._eventsBound = false;

        this.initializeElements();
        this.bindEvents();
        this.autoResize();
        this.enableUI();
    }

    initializeElements() {
        this.elements = {
            sendBtn: document.getElementById('sendBtn'),
            voiceBtn: document.getElementById('voiceBtn'),
            messageInput: document.getElementById('messageInput'),
            chatContainer: document.getElementById('chatContainer'),
            messageCount: document.getElementById('messageCount'),
            latency: document.getElementById('latency'),
            modeVoiceToVoice: document.getElementById('modeVoiceToVoice'),
            modeVoiceToText: document.getElementById('modeVoiceToText'),
            modeTextToVoice: document.getElementById('modeTextToVoice'),
            ttsSelect: document.getElementById('ttsSelect'),
            voiceSelect: document.getElementById('voiceSelect')
        };

        if (this.elements.ttsSelect) {
            this.ttsEngine = this.elements.ttsSelect.value || this.ttsEngine;
            this.elements.ttsSelect.addEventListener('change', e => {
                this.ttsEngine = e.target.value;
                this.updateVoiceOptions();
                this.addMessage('system', `TTS engine set to: ${this.ttsEngine}`);
            });
        }

        if (this.elements.voiceSelect) {
            this.voice = this.elements.voiceSelect.value || this.voice;
            this.elements.voiceSelect.addEventListener('change', e => {
                this.voice = e.target.value;
                this.addMessage('system', `Voice set to: ${this.voice}`);
            });
        }

        this.updateVoiceOptions();
    }

    updateVoiceOptions() {
        const voiceSelect = this.elements.voiceSelect;
        if (!voiceSelect) return;
        voiceSelect.innerHTML = '';

        let voices = [];
        if (this.ttsEngine === 'groq') {
            voices = [
                "Aaliyah-PlayAI","Adelaide-PlayAI","Angelo-PlayAI","Arista-PlayAI",
                "Atlas-PlayAI","Basil-PlayAI","Briggs-PlayAI","Calum-PlayAI",
                "Celeste-PlayAI","Cheyenne-PlayAI","Chip-PlayAI","Cillian-PlayAI",
                "Deedee-PlayAI","Eleanor-PlayAI","Fritz-PlayAI","Gail-PlayAI",
                "Indigo-PlayAI","Jennifer-PlayAI","Judy-PlayAI","Mamaw-PlayAI",
                "Mason-PlayAI","Mikail-PlayAI","Mitch-PlayAI","Nia-PlayAI",
                "Quinn-PlayAI","Ruby-PlayAI","Thunder-PlayAI"
            ];
        } else if (this.ttsEngine === 'gtts') {
            voices = ["default","en","en-us"];
        }

        voices.forEach(v => {
            const opt = document.createElement('option');
            opt.value = v;
            opt.textContent = v;
            voiceSelect.appendChild(opt);
        });

        this.voice = voiceSelect.value;
    }

    enableUI() {
        if (this.elements.messageInput) this.elements.messageInput.disabled = false;
        if (this.elements.sendBtn) this.elements.sendBtn.disabled = false;
        if (this.elements.voiceBtn) this.elements.voiceBtn.disabled = false;
    }

    bindEvents() {
        if (this._eventsBound) return;
        this._eventsBound = true;

        const { sendBtn, messageInput, voiceBtn, modeVoiceToVoice, modeVoiceToText, modeTextToVoice } = this.elements;

        if (sendBtn) sendBtn.addEventListener('click', () => this.sendMessage());
        if (messageInput) messageInput.addEventListener('keydown', e => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.sendMessage(); }
        });

        if (voiceBtn) {
            voiceBtn.addEventListener('click', () => {
                if (this.isRecording) this.stopRecording();
                else this.startRecording();
            });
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

    async sendMessage() {
        const text = this.elements.messageInput?.value.trim();
        if (!text) return;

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
                    session_id: this.sessionId,
                    user_id: this.identity,
                    user_message: text,
                    mode: this.conversationMode,
                    voice: this.voice
                })
            });
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            this.removeTypingIndicator();

            if (this.conversationMode === 'voice-to-text' && data.agent_response) {
                this.addMessage('assistant', data.agent_response);
            } else if (this.conversationMode === 'text-to-voice') {
                if (data.agent_response) this.addMessage('assistant', data.agent_response);
                if (data.audio_url) this.playAudio(data.audio_url);
            } else if (this.conversationMode === 'voice-to-voice' && data.audio_url) {
                this.playAudio(data.audio_url);
            }

            if (data.response_time_ms) this.recordLatency(data.response_time_ms);
        } catch (err) {
            this.removeTypingIndicator();
            console.error('Chat error:', err);
            this.addMessage('system', 'Error: backend unreachable or returned error');
        }
    }

    async startRecording() {
        if (this.isRecording) return;
        this.isRecording = true;
        this.recordedChunks = [];
        this.elements.voiceBtn.classList.add('recording');
        this.elements.voiceBtn.innerHTML = '<i class="fas fa-stop"></i>';

        try {
            this.userStream = await navigator.mediaDevices.getUserMedia({ audio: true });
            const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
            this.mediaRecorder = new MediaRecorder(this.userStream, { mimeType });
            this.mediaRecorder.ondataavailable = e => { if (e.data.size > 0) this.recordedChunks.push(e.data); };
            this.mediaRecorder.start();

            this._tempVoiceMessageId = `temp_voice_${Date.now()}`;
            this._addTempMessage(this._tempVoiceMessageId, "Recording...");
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
            this.mediaRecorder.stop();
            await new Promise(resolve => setTimeout(resolve, 120));
        }

        if (!this.recordedChunks.length) {
            this._removeTempMessage(this._tempVoiceMessageId);
            this.removeTypingIndicator();
            this.userStream?.getTracks().forEach(t => t.stop());
            this.userStream = null;
            this.mediaRecorder = null;
            return;
        }

        const blob = new Blob(this.recordedChunks, { type: this.recordedChunks[0].type || 'audio/webm' });

        try {
            const form = new FormData();
            form.append('audio', blob, 'voice.webm');
            form.append('session_id', this.sessionId);
            form.append('user_id', this.identity);
            form.append('mode', this.conversationMode);
            form.append('voice', this.voice);

            const url = this.conversationMode === 'voice-to-voice' ? '/chat' : '/transcribe';
            const res = await fetch(url, {
                method: 'POST',
                body: this.conversationMode === 'voice-to-voice' ? JSON.stringify({
                    session_id: this.sessionId,
                    user_id: this.identity,
                    user_message: '[voice input]',
                    mode: this.conversationMode,
                    voice: this.voice
                }) : form,
                headers: this.conversationMode === 'voice-to-voice' ? { 'Content-Type': 'application/json' } : undefined
            });

            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();

            if (this.conversationMode !== 'voice-to-voice') {
                if (data.transcript && data.transcript.trim().length > 0) {
                    this._updateTempMessage(this._tempVoiceMessageId, data.transcript);
                } else {
                    this._updateTempMessage(this._tempVoiceMessageId, '[could not transcribe]');
                }
            }

            if (this.conversationMode === 'voice-to-text' && data.agent_response) {
                this.addMessage('assistant', data.agent_response);
            } else if (this.conversationMode === 'text-to-voice') {
                if (data.agent_response) this.addMessage('assistant', data.agent_response);
                if (data.audio_url) this.playAudio(data.audio_url);
            } else if (this.conversationMode === 'voice-to-voice' && data.audio_url) {
                this.playAudio(data.audio_url);
            }

            if (data.response_time_ms) this.recordLatency(data.response_time_ms);
            this.incrementMessageCount();

        } catch (err) {
            console.error('Voice handling error:', err);
            if (this.conversationMode !== 'voice-to-voice') this._updateTempMessage(this._tempVoiceMessageId, '[recording failed]');
            this.addMessage('system', 'Error: backend unreachable or returned error');
        } finally {
            setTimeout(() => {
                this.userStream?.getTracks().forEach(t => t.stop());
                this.userStream = null;
                this.mediaRecorder = null;
                this.recordedChunks = [];
                this._tempVoiceMessageId = null;
                this.removeTypingIndicator();
            }, 400);
        }
    }

    playAudio(url) {
        if (!url) return;
        const audioUrl = url.startsWith('http') ? url : `${window.location.origin}${url.startsWith('/') ? url : '/' + url}`;
        this.audioPlayer.src = audioUrl;
        this.audioPlayer.play().catch(err => {
            console.warn('Audio playback failed:', err);
            this.addMessage('system', 'Audio playback failed. Click to play manually.');
        });
    }

    setMode(mode) {
        if (mode === this.conversationMode) return;
        this.conversationMode = mode;
        document.querySelectorAll('.mode-btn').forEach(btn => btn.classList.remove('active'));
        const btnMap = {
            'voice-to-voice': this.elements.modeVoiceToVoice,
            'voice-to-text': this.elements.modeVoiceToText,
            'text-to-voice': this.elements.modeTextToVoice
        };
        if (btnMap[mode]) btnMap[mode].classList.add('active');
        this.addMessage('system', `Mode changed to: ${mode.replace('-', ' → ')}`);
    }

    addMessage(type, content, timestamp = new Date()) {
        const div = document.createElement('div');
        div.className = `message ${type}`;
        const inner = document.createElement('div');
        inner.className = 'message-content';
        inner.innerHTML = type === 'system'
            ? `<i class="fas fa-info-circle mr-2"></i>${this.escapeHtml(content)}`
            : `<div><strong>${type==='user'?'You':'Assistant'}:</strong> ${this.escapeHtml(content)}</div>`;
        div.appendChild(inner);
        this.elements.chatContainer.appendChild(div);
        this.elements.chatContainer.scrollTop = this.elements.chatContainer.scrollHeight;
    }

    escapeHtml(text) { const div = document.createElement('div'); div.textContent = text; return div.innerHTML; }
    incrementMessageCount() { this.messageCount++; if (this.elements.messageCount) this.elements.messageCount.textContent = this.messageCount; }
    recordLatency(latency) { this.latencies.push(latency); if (this.latencies.length>10) this.latencies.shift(); if (this.elements.latency){const avg=Math.round(this.latencies.reduce((a,b)=>a+b,0)/this.latencies.length); this.elements.latency.textContent=`${avg}ms`; } }

    _addTempMessage(id, text) { const div=document.createElement('div'); div.className='message user temp-message'; div.id=id; div.innerHTML=`<div class="message-content">${this.escapeHtml(text)}</div>`; this.elements.chatContainer.appendChild(div); this.elements.chatContainer.scrollTop=this.elements.chatContainer.scrollHeight; }
    _updateTempMessage(id,text){ const div=document.getElementById(id); if(div){ const content=div.querySelector('.message-content'); if(content) content.innerHTML=this.escapeHtml(text); } }
    _removeTempMessage(id){ const div=document.getElementById(id); if(div) div.remove(); }

    addTypingIndicator(){ if(this._typingIndicatorId) return; const id=this._typingIndicatorId='typing-indicator'; const div=document.createElement('div'); div.id=id; div.className='message assistant typing'; div.innerHTML='<div class="message-content">...</div>'; this.elements.chatContainer.appendChild(div); this.elements.chatContainer.scrollTop=this.elements.chatContainer.scrollHeight; }
    removeTypingIndicator(){ if(!this._typingIndicatorId) return; const div=document.getElementById(this._typingIndicatorId); if(div) div.remove(); this._typingIndicatorId=null; }
}

document.addEventListener('DOMContentLoaded',()=>{ window.voiceAgent=new VoiceAgentClient(); });
export default VoiceAgentClient;
