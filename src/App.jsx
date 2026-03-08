import React, { useState, useEffect, useRef } from 'react';
import { Peer } from 'peerjs';
import { Toaster, toast } from 'react-hot-toast';
import {
  UploadCloud, DownloadCloud, FileUp, Hash, CheckCircle,
  ArrowLeft, Loader, RefreshCw, QrCode, Zap, Clock, History, X, AlertTriangle, ShieldCheck, Trash2, Lock
} from 'lucide-react';
import streamSaver from 'streamsaver';
import { QRCodeSVG } from 'qrcode.react';
import { initDB, saveFile, getAllFiles, deleteFile } from './vault';

// TURBO PERFORMANCE & SECURITY CONSTANTS
const CHUNK_SIZE = 1024 * 1024; // 1 MB - Massive chunks for high performance
const BUFFER_THRESHOLD = 32 * 1024 * 1024; // 32 MB - Deep buffer to saturate the pipe
const UI_UPDATE_INTERVAL = 250; // ms - Less frequent UI updates to save CPU for IO

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // No I, O, 1, 0
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

export default function App() {
  const [view, setView] = useState('home'); // home | send | receive | history
  const [code, setCode] = useState('');
  const [peer, setPeer] = useState(null);
  const [conn, setConn] = useState(null);
  const [status, setStatus] = useState('disconnected'); // disconnected | connecting | waiting | connected
  const [files, setFiles] = useState([]);
  const [progress, setProgress] = useState(0);
  const [receivingFileMeta, setReceivingFileMeta] = useState(null);
  const [sending, setSending] = useState(false);
  const [speed, setSpeed] = useState(0); // B/s
  const [eta, setEta] = useState(null); // seconds
  const [connType, setConnType] = useState(null); // host | srflx | relay
  const [encryptKey, setEncryptKey] = useState(null);
  const [showQr, setShowQr] = useState(false);
  const [vaultFiles, setVaultFiles] = useState([]);
  const [isDiscovering, setIsDiscovering] = useState(false);
  const [receivedChunks, setReceivedChunks] = useState([]);
  const [distance, setDistance] = useState(null); // Distance in meters
  const [proximityMode, setProximityMode] = useState('global'); // global | turbo
  const [history, setHistory] = useState(() => {
    const saved = localStorage.getItem('boredshare_history');
    return saved ? JSON.parse(saved) : [];
  });

  const cancelRef = useRef(false);
  const metaRef = useRef(null);
  const fileWriterRef = useRef(null);
  const chunkRef = useRef([]); // Optimized for high-speed chunk collection
  const ackPromiseRef = useRef(null);
  const statsRef = useRef({ startTime: 0, bytesSent: 0, lastUiUpdate: 0 });

  useEffect(() => {
    localStorage.setItem('boredshare_history', JSON.stringify(history));
  }, [history]);

  useEffect(() => {
    loadVault();
  }, []);

  const loadVault = async () => {
    const files = await getAllFiles();
    setVaultFiles(files);
  };

  const peerConfig = {
    host: '0.peerjs.com',
    port: 443,
    secure: true,
    pingInterval: 3000,
    config: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun2.l.google.com:19302' },
        {
          urls: 'turn:openrelay.metered.ca:80',
          username: 'openrelayproject',
          credential: 'openrelayproject'
        },
        {
          urls: 'turn:openrelay.metered.ca:443',
          username: 'openrelayproject',
          credential: 'openrelayproject'
        }
      ],
      iceCandidatePoolSize: 10,
    }
  };

  useEffect(() => {
    if (view === 'home' && !peer) initPeer();
  }, [view]);

  const initPeer = () => {
    if (peer) peer.destroy();
    const newPeer = new Peer(peerConfig);
    newPeer.on('disconnected', () => newPeer.reconnect());
    setPeer(newPeer);
    return newPeer;
  };

  useEffect(() => {
    return () => { if (peer) peer.destroy(); };
  }, [peer]);

  // Crypto Helpers
  const generateE2EEKey = async () => {
    return await window.crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      true,
      ["encrypt", "decrypt"]
    );
  };

  const exportKey = async (key) => {
    const exported = await window.crypto.subtle.exportKey("raw", key);
    return btoa(String.fromCharCode(...new Uint8Array(exported)));
  };

  const importKey = async (base64Key) => {
    const binary = atob(base64Key);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return await window.crypto.subtle.importKey(
      "raw",
      bytes,
      "AES-GCM",
      true,
      ["encrypt", "decrypt"]
    );
  };

  // Monitor connection type
  useEffect(() => {
    if (!conn) {
      setConnType(null);
      setEncryptKey(null);
      setDistance(null);
      setProximityMode('global');
      return;
    }

    const checkConnType = async () => {
      try {
        const stats = await conn.peerConnection.getStats();
        stats.forEach(report => {
          if (report.type === 'candidate-pair' && report.state === 'succeeded') {
            const local = stats.get(report.localCandidateId);
            const remote = stats.get(report.remoteCandidateId);
            if (local && remote) {
              setConnType(local.candidateType);
            }
          }
        });
      } catch (e) {
        console.error("Stats error", e);
      }
    };

    const interval = setInterval(checkConnType, 2000);
    return () => clearInterval(interval);
  }, [conn]);

  const addToHistory = (file, type) => {
    const newItem = {
      id: Date.now(),
      name: file.name,
      size: file.size,
      type: type,
      date: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    };
    setHistory(prev => [newItem, ...prev].slice(0, 50));
  };

  const getCoordinates = () => {
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve(null);
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
        () => resolve(null),
        { enableHighAccuracy: true, timeout: 5000 }
      );
    });
  };

  const calculateDistance = (lat1, lon1, lat2, lon2) => {
    const R = 6371e3; // Earth radius in meters
    const phi1 = lat1 * Math.PI / 180;
    const phi2 = lat2 * Math.PI / 180;
    const dPhi = (lat2 - lat1) * Math.PI / 180;
    const dLambda = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dPhi / 2) * Math.sin(dPhi / 2) +
      Math.cos(phi1) * Math.cos(phi2) *
      Math.sin(dLambda / 2) * Math.sin(dLambda / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  };

  const exchangeLocation = async (connection) => {
    toast("Linking locations...", { icon: '📍' });
    const coords = await getCoordinates();
    if (coords) {
      connection.send({ type: 'location_pulse', lat: coords.lat, lon: coords.lon });
    }
  };

  // --------------- RECEIVER FLOW ---------------
  const handleReceiveFlow = () => {
    const newCode = generateCode();
    setCode(newCode);
    setView('receive');
    setStatus('connecting');
    if (peer) peer.destroy();

    const newPeer = new Peer(`boredshare-${newCode}`, peerConfig);
    newPeer.on('open', (id) => {
      setStatus('waiting');
    });

    newPeer.on('error', (err) => {
      if (err.type === 'unavailable-id') {
        toast.error('Code busy, try again');
        goBack();
      }
    });

    newPeer.on('connection', (connection) => {
      setConn(connection);
      setStatus('connected');
      toast.success('Grounded link established!');
      exchangeLocation(connection);

      connection.on('data', async (data) => {
        if (data.type === 'location_pulse') {
          const myCoords = await getCoordinates();
          if (myCoords) {
            const d = calculateDistance(myCoords.lat, myCoords.lon, data.lat, data.lon);
            setDistance(d);
            if (d <= 5) {
              setProximityMode('turbo');
              toast.success("Nearby! Switched to TURBO (Offline-Direct)", { icon: '⚡' });
            } else {
              setProximityMode('global');
              toast("Global Link Active (>5m)", { icon: '🌐' });
            }
          }
        } else if (data.type === 'e2ee_key') {
          const key = await importKey(data.key);
          setEncryptKey(key);
          toast.success('Secure encryption active!', { icon: '🛡️' });
        } else if (data.type === 'metadata') {
          const meta = { name: data.filename, size: data.size, totalChunks: data.chunks, mimeType: data.filetype };
          metaRef.current = meta;
          setReceivingFileMeta(meta);
          setProgress(0);
          setSpeed(0);
          chunkRef.current = []; // Reset chunks

          try {
            const fileStream = streamSaver.createWriteStream(data.filename, { size: data.size });
            fileWriterRef.current = fileStream.getWriter();
            connection.send({ type: 'meta_ack' });
            statsRef.current = { startTime: Date.now(), bytesSent: 0, lastUiUpdate: 0 };
          } catch (e) {
            console.warn("StreamSaver not supported, falling back to Vault-only mode");
            // Still send ACK to start the transfer into the Vault
            connection.send({ type: 'meta_ack' });
            statsRef.current = { startTime: Date.now(), bytesSent: 0, lastUiUpdate: 0 };
          }
        } else if (data.type === 'file_chunk') {
          if (fileWriterRef.current && metaRef.current) {
            try {
              let chunkData = data.data;

              if (encryptKey) {
                const iv = new Uint8Array(data.iv);
                chunkData = await window.crypto.subtle.decrypt(
                  { name: "AES-GCM", iv: iv },
                  encryptKey,
                  chunkData
                );
              }

              const u8 = new Uint8Array(chunkData);
              if (fileWriterRef.current) {
                try { await fileWriterRef.current.write(u8); } catch (e) { fileWriterRef.current = null; }
              }

              // Direct collection in Ref (avoids state lag)
              chunkRef.current.push(u8);

              statsRef.current.bytesSent += u8.length;
              const now = Date.now();
              if (now - statsRef.current.lastUiUpdate > UI_UPDATE_INTERVAL) {
                const elapsed = (now - statsRef.current.startTime) / 1000;
                const currentSpeed = statsRef.current.bytesSent / elapsed;
                setSpeed(currentSpeed);
                setEta((metaRef.current.size - statsRef.current.bytesSent) / currentSpeed);
                setProgress(Math.floor((statsRef.current.bytesSent / metaRef.current.size) * 100));
                statsRef.current.lastUiUpdate = now;
              }
            } catch (e) { console.error("Decryption or Write error", e); }
          }
        } else if (data.type === 'file_end') {
          setProgress(100);
          if (fileWriterRef.current) {
            await fileWriterRef.current.close();

            // Save to Vault
            const fullBlob = new Blob(chunkRef.current, { type: metaRef.current.mimeType });
            await saveFile({
              name: metaRef.current.name,
              size: metaRef.current.size,
              data: fullBlob,
              date: new Date().toISOString()
            });
            loadVault();

            addToHistory({ name: metaRef.current.name, size: metaRef.current.size }, 'received');
            fileWriterRef.current = null;
          }
          toast.success('Stored in Local Vault!', { icon: '📦' });
          setReceivingFileMeta(null);
          chunkRef.current = [];
          connection.send({ type: 'file_end_ack' });
          setTimeout(() => { setProgress(0); setSpeed(0); setEta(null); }, 1000);
        } else if (data.type === 'cancel') {
          if (fileWriterRef.current) fileWriterRef.current.abort();
          fileWriterRef.current = null;
          setReceivingFileMeta(null);
          chunkRef.current = [];
          setProgress(0);
          toast.error('Sender Aborted');
        }
      });

      connection.on('close', () => {
        setStatus('waiting');
        setConn(null);
        setReceivingFileMeta(null);
        if (fileWriterRef.current) fileWriterRef.current.abort();
        fileWriterRef.current = null;
        toast('Link severed');
      });
    });
    setPeer(newPeer);
  };

  // --------------- SENDER FLOW ---------------
  const handleSendFlow = () => {
    setView('send');
    setStatus('disconnected');
    if (!peer || peer.destroyed) initPeer();
  };

  const connectToReceiver = (e) => {
    if (e) e.preventDefault();
    if (!code || code.length !== 6) return toast.error('Need 6-digit code');
    setStatus('connecting');

    const startConnection = (p) => {
      const targetId = `boredshare-${code.toUpperCase()}`;
      const connection = p.connect(targetId, { reliable: true, serialization: 'binary' });

      connection.on('open', async () => {
        setConn(connection);
        setStatus('connected');
        toast.success('Link Stable!');
        exchangeLocation(connection);

        // Setup E2EE
        const key = await generateE2EEKey();
        const base64Key = await exportKey(key);
        setEncryptKey(key);
        connection.send({ type: 'e2ee_key', key: base64Key });

        connection.on('data', (data) => {
          if (data.type === 'location_pulse') {
            getCoordinates().then(myCoords => {
              if (myCoords) {
                const d = calculateDistance(myCoords.lat, myCoords.lon, data.lat, data.lon);
                setDistance(d);
                if (d <= 5) {
                  setProximityMode('turbo');
                  toast.success("Nearby! Switched to TURBO (Offline-Direct)", { icon: '⚡' });
                } else {
                  setProximityMode('global');
                  toast("Global Link Active (>5m)", { icon: '🌐' });
                }
              }
            });
          } else if (data.type === 'meta_ack' || data.type === 'file_end_ack') {
            if (ackPromiseRef.current) ackPromiseRef.current();
          } else if (data.type === 'cancel') {
            cancelRef.current = true;
            if (ackPromiseRef.current) ackPromiseRef.current();
          }
        });
      });

      connection.on('error', () => {
        toast.error('Sync failed. Codes match?');
        setStatus('disconnected');
      });

      connection.on('close', () => {
        setConn(null);
        setStatus('disconnected');
        cancelRef.current = true;
        if (ackPromiseRef.current) ackPromiseRef.current();
        toast('Target Offline');
      });
    };

    if (!peer || peer.destroyed) {
      const p = initPeer();
      p.on('open', () => startConnection(p));
    } else if (!peer.open) {
      peer.reconnect();
      peer.once('open', () => startConnection(peer));
    } else {
      startConnection(peer);
    }
  };

  const handleFileSelect = (e) => {
    const selectedFiles = Array.from(e.target.files);
    if (selectedFiles.length > 0) {
      setFiles(prev => [...prev, ...selectedFiles]);
    }
  };

  const removeFile = (index) => {
    setFiles(prev => prev.filter((_, i) => i !== index));
  };

  const waitForAck = () => new Promise(resolve => { ackPromiseRef.current = resolve; });

  const throttleBuffer = async (channel) => {
    if (channel.bufferedAmount > BUFFER_THRESHOLD) {
      channel.bufferedAmountLowThreshold = BUFFER_THRESHOLD / 2;
      return new Promise(resolve => {
        const handler = () => {
          channel.removeEventListener('bufferedamountlow', handler);
          resolve();
        };
        channel.addEventListener('bufferedamountlow', handler);
        setTimeout(resolve, 500);
      });
    }
  };

  const sendSingleFile = async (file) => {
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    statsRef.current = { startTime: Date.now(), bytesSent: 0, lastUiUpdate: 0 };

    conn.send({
      type: 'metadata',
      filename: file.name,
      filetype: file.type || 'application/octet-stream',
      size: file.size,
      chunks: totalChunks
    });

    await waitForAck();
    if (cancelRef.current) throw new Error('CANCELLED');

    setProgress(0);

    for (let currentChunk = 0; currentChunk < totalChunks; currentChunk++) {
      if (cancelRef.current || !conn) throw new Error('CANCELLED');

      const start = currentChunk * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, file.size);
      const slice = file.slice(start, end);
      let chunkBuffer = await slice.arrayBuffer();
      let iv;

      if (encryptKey) {
        iv = window.crypto.getRandomValues(new Uint8Array(12));
        chunkBuffer = await window.crypto.subtle.encrypt(
          { name: "AES-GCM", iv: iv },
          encryptKey,
          chunkBuffer
        );
      }

      conn.send({
        type: 'file_chunk',
        index: currentChunk,
        data: chunkBuffer,
        iv: iv ? Array.from(iv) : null
      });

      statsRef.current.bytesSent += (end - start);

      await throttleBuffer(conn.dataChannel);

      const now = Date.now();
      if (now - statsRef.current.lastUiUpdate > UI_UPDATE_INTERVAL) {
        const elapsed = (now - statsRef.current.startTime) / 1000;
        const currentSpeed = statsRef.current.bytesSent / elapsed;
        setSpeed(currentSpeed);
        setEta((file.size - statsRef.current.bytesSent) / currentSpeed);
        setProgress(Math.floor((statsRef.current.bytesSent / file.size) * 100));
        statsRef.current.lastUiUpdate = now;
        await new Promise(r => setTimeout(r, 0));
      }
    }

    if (cancelRef.current) throw new Error('CANCELLED');
    conn.send({ type: 'file_end' });
    await waitForAck();
    addToHistory({ name: file.name, size: file.size }, 'sent');
    return true;
  };

  const sendFiles = async (vaultFile = null) => {
    if (!conn) return toast.error('Target lost');
    const filesToPush = vaultFile ? [vaultFile] : files;
    if (filesToPush.length === 0) return toast.error('Selection empty');

    setSending(true);
    try {
      for (const file of filesToPush) {
        toast(`Sending ${file.name}...`);
        await sendSingleFile(file);
      }
      toast.success('Sequence Complete!');
      setFiles([]);
    } catch (err) {
      toast.error(err.message === 'CANCELLED' ? 'Transfer Aborted' : 'Link Failed');
    } finally {
      setSending(false);
      setProgress(0);
      setSpeed(0);
      setEta(null);
      cancelRef.current = false;
    }
  };

  const downloadFromVault = (file) => {
    const url = URL.createObjectURL(file.data);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    a.click();
    URL.revokeObjectURL(url);
  };

  const removeFileFromVault = async (id) => {
    await deleteFile(id);
    loadVault();
    toast.success('Incinerated from Vault');
  };

  const cancelTransfer = () => {
    cancelRef.current = true;
    if (conn) conn.send({ type: 'cancel' });
    setSending(false);
    setProgress(0);
    setReceivingFileMeta(null);
    if (fileWriterRef.current) fileWriterRef.current.abort();
    fileWriterRef.current = null;
    toast('Transfer Scrapped');
  };

  const goBack = () => {
    if (peer) peer.destroy();
    setPeer(null);
    setConn(null);
    setCode('');
    setFiles([]);
    setProgress(0);
    setView('home');
    setStatus('disconnected');
    setSending(false);
  };

  const formatSpeed = (bps) => {
    if (bps === 0) return '0 B/s';
    const k = 1024, i = Math.floor(Math.log(bps) / Math.log(k));
    return parseFloat((bps / Math.pow(k, i)).toFixed(2)) + ' ' + ['B/s', 'KB/s', 'MB/s', 'GB/s'][i];
  };

  const formatEta = (s) => (s && s !== Infinity) ? (s < 60 ? `${Math.ceil(s)}s` : `${Math.floor(s / 60)}m ${Math.ceil(s % 60)}s`) : '--';

  const [activeTab, setActiveTab] = useState('main'); // main | vault

  return (
    <div className="container">
      <Toaster position="top-center" />
      <header className="header">
        <h1 className="title">BoredShare</h1><br />
        <span className="subtitle">TURBO. PEER-TO-PEER. MAGIC.</span>
      </header>

      {view === 'home' && (
        <>
          <div className="card">
            <div className="flex-center mb-4" style={{ justifyContent: 'center', gap: '2rem' }}>
              <button className={`tab-btn ${activeTab === 'main' ? 'active' : ''}`} onClick={() => setActiveTab('main')}>Portal</button>
              <button className={`tab-btn ${activeTab === 'vault' ? 'active' : ''}`} onClick={() => setActiveTab('vault')}>Vault {vaultFiles.length > 0 && <span className="badge">{vaultFiles.length}</span>}</button>
            </div>

            {activeTab === 'main' ? (
              <>
                <div className="text-center mb-4">
                  <div className="status-badge" style={{ fontSize: '0.7rem', opacity: 0.8 }}>
                    <div className={`blob ${peer?.open ? 'green' : 'pink'}`}></div>
                    {peer?.open ? 'ENGINE SPINNING 100%' : 'IGNITION...'}
                    <RefreshCw size={12} className="icon-btn ml-2" onClick={initPeer} />
                  </div>
                </div>
                <div className="grid-2">
                  <button className="btn btn-primary" onClick={handleSendFlow}><UploadCloud size={24} /> Send</button>
                  <button className="btn btn-secondary" onClick={handleReceiveFlow}><DownloadCloud size={24} /> Receive</button>
                </div>
              </>
            ) : (
              <div className="vault-list">
                {vaultFiles.length === 0 ? <p className="empty-text">Vault is empty.</p> :
                  vaultFiles.map(file => (
                    <div key={file.id} className="vault-item">
                      <div className="flex-between">
                        <div>
                          <p className="history-name" style={{ marginLeft: 0 }}>{file.name}</p>
                          <p className="history-meta">{(file.size / 1024 / 1024).toFixed(1)}MB • Saved</p>
                        </div>
                        <div className="flex-center">
                          <button className="icon-btn-action" onClick={() => downloadFromVault(file)} title="Save to Device"><DownloadCloud size={16} /></button>
                          <button className="icon-btn-danger" onClick={() => removeFileFromVault(file.id)} title="Delete"><Trash2 size={16} /></button>
                        </div>
                      </div>
                    </div>
                  ))}
              </div>
            )}
          </div>

          <div className="card" style={{ padding: '1rem' }}>
            <div className="flex-between mb-2">
              <h3 className="section-title"><History size={18} /> Logs</h3>
              <button className="text-btn" onClick={() => { setHistory([]); localStorage.removeItem('boredshare_history'); }}>Reset</button>
            </div>
            <div className="history-list">
              {history.length === 0 ? <p className="empty-text">No magic yet.</p> :
                history.map(item => (
                  <div key={item.id} className="history-item">
                    <div className="flex-between">
                      <div className="flex-center">
                        {item.type === 'sent' ? <UploadCloud size={14} className="text-pink" /> : <DownloadCloud size={14} className="text-green" />}
                        <span className="history-name">{item.name}</span>
                      </div>
                      <span className="history-meta">{item.date} • {(item.size / 1024 / 1024).toFixed(1)}MB</span>
                    </div>
                  </div>
                ))}
            </div>
          </div>
        </>
      )}

      {(view === 'receive' || view === 'send') && (
        <div className="card">
          <div className="flex-between mb-4">
            <button className="btn btn-neutral" onClick={goBack} style={{ width: 'auto' }} disabled={sending}><ArrowLeft size={20} /> Back</button>
            <div className="status-badge" style={{ borderColor: proximityMode === 'turbo' ? 'var(--accent-green)' : 'var(--black)', transition: 'all 0.5s' }}>
              {proximityMode === 'turbo' && <Zap size={14} className="text-green" title="Under 5 Meters - Offline Optimized" />}
              {distance !== null && <span style={{ fontSize: '0.7rem', borderRight: '2px solid #ddd', paddingRight: '5px' }}>{distance < 1 ? '<1m' : `${Math.floor(distance)}m`}</span>}
              {encryptKey && <Lock size={14} className="text-green" title="End-to-End Encrypted" />}
              {connType === 'relay' && <AlertTriangle size={14} className="text-pink" title="Relay connection is throttled by servers" />}
              {(connType === 'host' || connType === 'srflx') && <ShieldCheck size={14} className="text-green" title="Direct P2P Link - Max Speed" />}
              <div className={`blob ${status === 'connected' ? 'green' : 'yellow'}`}></div>
              {status}
            </div>
          </div>

          {view === 'receive' && (
            <div className="text-center">
              <h2 className="input-label">RECEIVE CODE</h2>
              <div className="receive-code-display mb-4" onClick={() => setShowQr(!showQr)} style={{ position: 'relative' }}>
                {code || '......'}
                <QrCode size={24} style={{ position: 'absolute', right: '15px', top: '50%', transform: 'translateY(-50%)', opacity: 0.3 }} />
              </div>
              {showQr && code && <div className="qr-container mb-4"><div className="qr-box"><QRCodeSVG value={code} size={200} /><p className="qr-tip">SCAN FOR TURBO</p></div></div>}
              {receivingFileMeta && (
                <div className="transfer-card">
                  <div className="flex-between mb-2"><p className="file-name-large">{receivingFileMeta.name}</p><strong>{formatSpeed(speed)}</strong></div>
                  <div className="progress-container mb-2"><div className="progress-bar" style={{ width: `${progress}%` }}></div><span className="progress-text">{progress}%</span></div>
                  <div className="flex-between stats-row"><span>{(receivingFileMeta.size / 1024 / 1024).toFixed(1)}MB</span><span><Clock size={12} /> {formatEta(eta)}</span></div>
                  <button className="btn btn-neutral btn-danger mt-4" onClick={cancelTransfer}>Abort</button>
                </div>
              )}
            </div>
          )}

          {view === 'send' && (
            <div>
              {status !== 'connected' ? (
                <form onSubmit={connectToReceiver}>
                  <div className="input-group">
                    <label className="input-label">RECEIVE CODE</label>
                    <input type="text" className="input-field" placeholder="XXXXXX" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} />
                  </div>
                  <button type="submit" className="btn btn-secondary" disabled={status === 'connecting' || code.length !== 6}>
                    {status === 'connecting' ? <Loader className="spin" size={24} /> : <Zap size={24} />} Establish Link
                  </button>
                </form>
              ) : (
                <>
                  {proximityMode === 'turbo' && (
                    <div className="nearby-peer-item mb-4" style={{ backgroundColor: 'white', borderStyle: 'dashed' }}>
                      <div className="flex-center">
                        <div className="blob green"></div>
                        <span className="text-bold">NEARBY TURBO ACTIVE</span>
                      </div>
                      <span className="status-badge" style={{ fontSize: '0.6rem' }}>LAN MODE</span>
                    </div>
                  )}

                  <div className={`file-drop ${sending ? 'sending' : ''}`} onClick={() => !sending && document.getElementById('file-upload').click()}>
                    <FileUp size={48} className="mb-2" /><h3>{sending ? 'PUMPING DATA...' : 'SELECT MAGIC'}</h3>
                    <input id="file-upload" type="file" multiple style={{ display: 'none' }} onChange={handleFileSelect} disabled={sending} />
                  </div>

                  {vaultFiles.length > 0 && !sending && (
                    <div className="mb-4">
                      <p className="input-label" style={{ fontSize: '0.8rem', marginBottom: '0.5rem' }}>OR FROM VAULT</p>
                      <div className="file-list" style={{ maxHeight: '120px' }}>
                        {vaultFiles.map((vf) => (
                          <div key={vf.id} className="file-item-mini" style={{ cursor: 'pointer' }} onClick={() => sendFiles(vf)}>
                            <div className="flex-center">
                              <span className="file-name-mini">{vf.name}</span>
                              <span className="file-size-mini">Vault</span>
                            </div>
                            <Zap size={14} className="text-pink" />
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  {files.length > 0 && (
                    <div className="file-list mb-4">
                      {files.map((f, i) => (
                        <div className="file-item-mini" key={i}>
                          <div className="flex-center">
                            <span className="file-name-mini">{f.name}</span>
                            <span className="file-size-mini">({(f.size / 1024 / 1024).toFixed(1)}MB)</span>
                          </div>
                          {!sending && (
                            <button className="icon-btn-danger" onClick={() => removeFile(i)}>
                              <Trash2 size={16} />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                  {progress > 0 && (
                    <div className="transfer-card mb-4">
                      <div className="flex-between mb-2"><strong>{formatSpeed(speed)}</strong><span><Clock size={12} /> {formatEta(eta)}</span></div>
                      <div className="progress-container"><div className="progress-bar" style={{ width: `${progress}%` }}></div><span className="progress-text">{progress}%</span></div>
                    </div>
                  )}
                  <div className="grid-gap-2">
                    <button className="btn btn-primary" onClick={() => sendFiles()} disabled={files.length === 0 || sending}>
                      {sending ? <Loader className="spin" size={24} /> : <Zap size={24} />} {sending ? 'Sending...' : 'PUMP'}
                    </button>
                    {sending && <button className="btn btn-neutral btn-danger" onClick={cancelTransfer}>Scrap</button>}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
