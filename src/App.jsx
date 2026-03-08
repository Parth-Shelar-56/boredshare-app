import React, { useState, useEffect, useRef } from 'react';
import { Peer } from 'peerjs';
import { Toaster, toast } from 'react-hot-toast';
import { UploadCloud, DownloadCloud, FileUp, Hash, CheckCircle, ArrowLeft, Loader, RefreshCw } from 'lucide-react';
import streamSaver from 'streamsaver';

const CHUNK_SIZE = 256 * 1024; // 256 KB - Optimal for High-Latency cross-network
const MAX_BUFFERED_AMOUNT = 2 * 1024 * 1024; // 2MB limit to prevent browser clogging
const WINDOW_SIZE = 4; // Sliding window: send 4 chunks then wait for the first to be ACK'd

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // No I, O, 1, 0
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

// --- E2EE CRYPTO UTILITIES ---
const SALT = 'BoredShare_Secure_Salt_2024';

async function deriveAESKey(code) {
  const enc = new TextEncoder();
  const keyMaterial = await window.crypto.subtle.importKey(
    'raw',
    enc.encode(code),
    'PBKDF2',
    false,
    ['deriveBits', 'deriveKey']
  );
  return window.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: enc.encode(SALT),
      iterations: 100000,
      hash: 'SHA-256'
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptData(data, key) {
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await window.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    data
  );
  return { iv, encrypted };
}

async function decryptData(encrypted, key, iv) {
  try {
    return await window.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      encrypted
    );
  } catch (e) {
    throw new Error('Decryption Failed: Integrity Compromised or Wrong Key');
  }
}

async function calculateHash(blob) {
  const buffer = await blob.arrayBuffer();
  const hashBuffer = await window.crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hashBuffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}
// --- END CRYPTO UTILITIES ---

const Header = React.memo(() => (
  <header className="header" style={{ marginBottom: '2rem', textAlign: 'center' }}>
    <h1 className="title" style={{ margin: 0, fontWeight: 900, color: '#111' }}>BoredShare</h1>
    <span className="subtitle" style={{ opacity: 0.8, fontSize: '1rem', fontWeight: 600 }}>P2P File Magic. No Servers.</span>
  </header>
));

export default function App() {
  const [view, setView] = useState('home'); // home | send | receive
  const [code, setCode] = useState('');
  const [status, setStatus] = useState('disconnected'); // disconnected | connecting | waiting | connected
  const [files, setFiles] = useState([]);
  const [progress, setProgress] = useState(0);
  const [receivingFileMeta, setReceivingFileMeta] = useState(null);
  const [sending, setSending] = useState(false);
  const [signalOnline, setSignalOnline] = useState(false);

  // Refs for reliable closure access in data channel events
  const peerRef = useRef(null);
  const connRef = useRef(null);
  const keyRef = useRef(null);
  const metaRef = useRef(null);
  const fileWriterRef = useRef(null);
  const ackPromiseRef = useRef(null);
  const cancelRef = useRef(false);

  // Peer configuration optimized for Global Cross-Network (LTE/5G to WiFi)
  const peerConfig = {
    host: '0.peerjs.com',
    port: 443,
    secure: true,
    pingInterval: 5000,
    config: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun2.l.google.com:19302' },
        { urls: 'stun:stun3.l.google.com:19302' },
        { urls: 'stun:stun4.l.google.com:19302' },
        {
          urls: [
            'turn:openrelay.metered.ca:80',
            'turn:openrelay.metered.ca:443',
            'turn:openrelay.metered.ca:443?transport=tcp'
          ],
          username: 'openrelayproject',
          credential: 'openrelayproject'
        }
      ],
      iceCandidatePoolSize: 20,
      iceTransportPolicy: 'all'
    }
  };

  useEffect(() => {
    if (view === 'home' && !peerRef.current) {
      initPeer();
    }
  }, [view]);

  const initPeer = () => {
    if (peerRef.current) peerRef.current.destroy();

    const newPeer = new Peer(peerConfig);
    peerRef.current = newPeer;

    newPeer.on('open', () => {
      setSignalOnline(true);
    });

    newPeer.on('disconnected', () => {
      console.log('Peer disconnected from server, reconnecting...');
      setSignalOnline(false);
      newPeer.reconnect();
    });

    return newPeer;
  };

  useEffect(() => {
    return () => {
      if (peerRef.current) peerRef.current.destroy();
    };
  }, []);

  // --------------- RECEIVER FLOW ---------------
  const handleReceiveFlow = () => {
    const newCode = generateCode();
    setCode(newCode);
    setView('receive');
    setStatus('connecting');

    const setupReceiver = async () => {
      if (peerRef.current) peerRef.current.destroy();
      const targetId = `boredshare-${newCode}`;
      console.log('Initializing Receiver Peer:', targetId);

      const newPeer = new Peer(targetId, peerConfig);
      peerRef.current = newPeer;

      console.log('Deriving E2EE Key for Receiver...');
      keyRef.current = await deriveAESKey(newCode);

      newPeer.on('open', (id) => {
        console.log('Receiver Peer ID open:', id);
        setStatus('waiting');
        setSignalOnline(true);
      });

      newPeer.on('error', (err) => {
        console.error('Receiver Peer Error:', err);
        if (err.type === 'unavailable-id') {
          toast.error('Code already in use, please try again.');
          goBack();
        } else {
          toast.error('Receiver Error: ' + err.type);
        }
      });

      newPeer.on('connection', (connection) => {
        console.log('Incoming connection from sender');
        connRef.current = connection;
        setStatus('connected');
        toast.success('Sender connected!');

        connection.on('data', async (data) => {
          if (data.type === 'metadata') {
            console.log('Metadata received');
            const meta = {
              name: data.filename,
              type: data.filetype,
              size: data.size,
              totalChunks: data.chunks
            };
            metaRef.current = meta;
            setReceivingFileMeta(meta);
            setProgress(0);

            try {
              const cleanName = data.filename.replace(/[<>:"/\\|?*]/g, '_');
              const fileStream = streamSaver.createWriteStream(cleanName, {
                size: data.size
              });
              fileWriterRef.current = fileStream.getWriter();
              connection.send({ type: 'meta_ack' });
            } catch (e) {
              console.error("StreamSaver error:", e);
              toast.error("Failed to start stream");
            }
          } else if (data.type === 'file_chunk') {
            if (!keyRef.current) return;

            try {
              const decrypted = await decryptData(data.data, keyRef.current, new Uint8Array(data.iv));
              const u8 = new Uint8Array(decrypted);

              if (fileWriterRef.current) {
                await fileWriterRef.current.write(u8);
                // Send index-specific ACK 
                connection.send({ type: 'chunk_ack', index: data.index });
              }

              if (metaRef.current) {
                const perc = Math.floor(((data.index + 1) / metaRef.current.totalChunks) * 100);
                setProgress(perc);
              }
            } catch (e) {
              console.error("Decryption/Write error:", e);
              toast.error("Integrity mismatch! Cancelling.");
              cancelTransfer();
            }
          } else if (data.type === 'file_end') {
            console.log('File received fully');
            setProgress(100);
            if (fileWriterRef.current) {
              try { await fileWriterRef.current.close(); } catch (e) { }
              fileWriterRef.current = null;
            }
            toast.success(`${metaRef.current?.name} received securely!`);
            setReceivingFileMeta(null);
            metaRef.current = null;
            connection.send({ type: 'file_end_ack' });
            setTimeout(() => setProgress(0), 500);
          } else if (data.type === 'cancel') {
            handleCancelRemote();
          }
        });

        connection.on('close', () => {
          setStatus('waiting');
          connRef.current = null;
          setReceivingFileMeta(null);
          metaRef.current = null;
          setProgress(0);
          if (fileWriterRef.current) {
            try { fileWriterRef.current.abort(); } catch (e) { }
            fileWriterRef.current = null;
          }
          toast('Sender disconnected');
        });
      });

      newPeer.on('close', () => setSignalOnline(false));
    };

    setupReceiver();
  };

  // --------------- SENDER FLOW ---------------
  const handleSendFlow = () => {
    setView('send');
    setStatus('disconnected');
  };

  const connectToReceiver = (e) => {
    if (e) e.preventDefault();
    if (!code || code.length !== 6) return toast.error('Enter a valid 6-digit code');

    setStatus('connecting');

    const startConnection = (p) => {
      const targetId = `boredshare-${code.toUpperCase()}`;
      console.log('Connecting to receiver:', targetId);

      const connection = p.connect(targetId, {
        reliable: true,
        serialization: 'binary'
      });

      const handleFail = (err) => {
        console.error('Connection failed:', err);
        toast.error('Failed to bridge connection. Try again.');
        setStatus('disconnected');
      };

      connection.on('open', async () => {
        console.log('P2P Channel Open, deriving E2EE keys...');
        keyRef.current = await deriveAESKey(code.toUpperCase());
        connRef.current = connection;
        setStatus('connected');
        toast.success('Secure channel established!');

        // Setup ACK listener
        connection.on('data', (data) => {
          if (data.type === 'chunk_ack' || data.type === 'meta_ack' || data.type === 'file_end_ack') {
            if (ackPromiseRef.current) ackPromiseRef.current(data.index);
          } else if (data.type === 'cancel') {
            cancelRef.current = true;
            if (ackPromiseRef.current) ackPromiseRef.current(-1);
          }
        });
      });

      connection.on('error', handleFail);

      setTimeout(() => {
        if (status === 'connecting') {
          handleFail('Timeout');
        }
      }, 20000);

      connection.on('close', () => {
        console.log('Connection closed per remote request');
        connRef.current = null;
        setStatus('disconnected');
        cancelRef.current = true;
        if (ackPromiseRef.current) ackPromiseRef.current();
        toast('Receiver closed connection');
      });
    };

    if (!peerRef.current || peerRef.current.destroyed) {
      const p = initPeer();
      p.on('open', () => startConnection(p));
    } else if (!peerRef.current.open) {
      peerRef.current.reconnect();
      peerRef.current.once('open', () => startConnection(peerRef.current));
    } else {
      startConnection(peerRef.current);
    }
  };

  const handleFileSelect = (e) => {
    const selectedFiles = Array.from(e.target.files);
    if (selectedFiles.length > 0) {
      setFiles(selectedFiles);
    }
  };

  const waitForAck = (targetIndex) => {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('ACK_TIMEOUT')), 15000);
      ackPromiseRef.current = (receivedIndex) => {
        if (targetIndex === undefined || receivedIndex >= targetIndex) {
          clearTimeout(timeout);
          resolve();
        }
      };
    });
  };

  const waitForBuffer = async (conn) => {
    while (conn.bufferedAmount > MAX_BUFFERED_AMOUNT) {
      if (cancelRef.current) return;
      await new Promise(r => setTimeout(r, 50));
    }
  };

  const sendSingleFile = async (file) => {
    if (!connRef.current || !keyRef.current) throw new Error('NO_CONNECTION_OR_KEY');

    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

    // Send metadata
    connRef.current.send({
      type: 'metadata',
      filename: file.name,
      filetype: file.type || 'application/octet-stream',
      size: file.size,
      chunks: totalChunks
    });

    // Wait for receiver to setup stream
    await waitForAck();
    if (cancelRef.current) throw new Error('CANCELLED');

    setProgress(0);

    for (let currentChunk = 0; currentChunk < totalChunks; currentChunk++) {
      if (cancelRef.current) throw new Error('CANCELLED');

      // 1. Backpressure: Don't overflow the local browser pipe
      await waitForBuffer(connRef.current);

      const start = currentChunk * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, file.size);
      const slice = file.slice(start, end);

      const arrayBuffer = await slice.arrayBuffer();
      const { iv, encrypted } = await encryptData(arrayBuffer, keyRef.current);

      // Send encrypted chunk (Uint8Array directly for better speed)
      connRef.current.send({
        type: 'file_chunk',
        index: currentChunk,
        data: encrypted,
        iv: iv
      });

      // 2. Sliding Window: Only wait for every [WINDOW_SIZE] chunks
      if (currentChunk % WINDOW_SIZE === 0 || currentChunk === totalChunks - 1) {
        await waitForAck(currentChunk);
      }

      if (cancelRef.current) throw new Error('CANCELLED');
      setProgress(Math.floor(((currentChunk + 1) / totalChunks) * 100));
    }

    if (cancelRef.current) throw new Error('CANCELLED');
    connRef.current.send({ type: 'file_end' });
    // Wait for receiver to close stream properly
    await waitForAck();
    return true;
  };

  const sendFiles = async () => {
    if (!connRef.current) return toast.error('No connection');
    if (files.length === 0) return toast.error('No files selected');

    setSending(true);
    cancelRef.current = false;
    try {
      for (const file of files) {
        toast(`Sending ${file.name}...`);
        await sendSingleFile(file);
      }
      toast.success('All files sent successfully!');
    } catch (err) {
      console.error('Send error:', err);
      if (err.message === 'CANCELLED') {
        toast.error('Transfer cancelled');
      } else if (err.message === 'NO_CONNECTION_OR_KEY') {
        toast.error('Encryption keys lost. Reconnect.');
      } else {
        toast.error('File transfer interrupted');
      }
    } finally {
      setSending(false);
      setProgress(0);
      setFiles([]);
    }
  };

  const cancelTransfer = () => {
    console.log('User clicked Stop Transfer');
    cancelRef.current = true;
    if (connRef.current) {
      connRef.current.send({ type: 'cancel' });
    }
    handleCancelRemote();
  };

  const handleCancelRemote = () => {
    setSending(false);
    setProgress(0);
    setReceivingFileMeta(null);
    metaRef.current = null;
    if (fileWriterRef.current) {
      try { fileWriterRef.current.abort(); } catch (e) { }
      fileWriterRef.current = null;
    }
    toast('Transfer stopped');
  };

  const goBack = () => {
    if (peerRef.current) peerRef.current.destroy();
    peerRef.current = null;
    connRef.current = null;
    keyRef.current = null;
    setSignalOnline(false);
    setCode('');
    setFiles([]);
    setProgress(0);
    setView('home');
    setStatus('disconnected');
    setSending(false);
  };

  const resetSignal = () => {
    toast('Resetting signal identity...');
    initPeer();
  };

  return (
    <div className="container">
      <Toaster position="top-center" />

      <Header />

      {view === 'home' && (
        <div className="card">
          <div className="text-center mb-4">
            <div className="status-badge" style={{ fontSize: '0.7rem', opacity: 0.8 }}>
              <div className={`blob ${signalOnline ? 'green' : 'pink'}`}></div>
              {signalOnline ? 'SIGNAL ONLINE' : 'WAKING UP SIGNAL...'}
              <RefreshCw
                size={12}
                style={{ marginLeft: '8px', cursor: 'pointer' }}
                onClick={resetSignal}
                title="Reset Identity"
              />
            </div>
          </div>
          <div className="grid-2">
            <button className="btn btn-primary" onClick={handleSendFlow}>
              <UploadCloud size={24} />
              Send Files
            </button>
            <button className="btn btn-secondary" onClick={handleReceiveFlow}>
              <DownloadCloud size={24} />
              Receive Files
            </button>
          </div>
        </div>
      )}

      {view === 'receive' && (
        <div className="card">
          <button className="btn btn-neutral mb-4" onClick={goBack} style={{ width: 'auto' }}>
            <ArrowLeft size={20} /> Back
          </button>

          <div className="text-center">
            <div className="status-badge mb-4">
              <div className={`blob ${status === 'connected' ? 'green' : (status === 'waiting' || status === 'connecting') ? 'yellow' : 'pink'}`}></div>
              {status === 'connecting' ? 'Setting up...' :
                status === 'waiting' ? 'Waiting for sender...' :
                  'Connected!'}
            </div>

            <h2 style={{ fontWeight: 800, fontSize: '1.5rem', marginBottom: '1rem' }}>YOUR RECEIVE CODE</h2>
            <div className="input-group">
              <div
                className="receive-code-display"
                style={{
                  fontSize: '4rem',
                  fontWeight: 900,
                  letterSpacing: '10px',
                  textAlign: 'center',
                  border: '4px solid #111',
                  borderRadius: '16px',
                  padding: '1rem',
                  backgroundColor: '#FFD166',
                  textShadow: '2px 2px 0 #fff',
                  position: 'relative',
                  overflow: 'hidden'
                }}>
                <span style={{ position: 'relative', zIndex: 2 }}>{code || '......'}</span>
                <div style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  height: '100%',
                  backgroundColor: 'rgba(255,255,255,0.1)',
                  pointerEvents: 'none'
                }}></div>
              </div>
            </div>

            <div style={{ fontSize: '0.8rem', fontWeight: 700, opacity: 0.7, marginTop: '5px' }}>
              🔒 ENCRYPTED WITH AES-256 GCM
            </div>

            {receivingFileMeta && (
              <div className="mt-4" style={{ textAlign: 'left', border: '2px solid #111', padding: '1rem', borderRadius: '8px', backgroundColor: '#fff' }}>
                <p><strong>Incoming:</strong> {receivingFileMeta.name}</p>
                <p><strong>Size:</strong> {(receivingFileMeta.size / 1024 / 1024).toFixed(2)} MB</p>
                <div className="progress-container mb-4">
                  <div className="progress-bar" style={{ width: `${progress}%` }}></div>
                  <span className="progress-text">{progress}%</span>
                </div>
                <button className="btn btn-neutral" onClick={cancelTransfer} style={{ width: '100%', borderColor: '#ff4b91', color: '#ff4b91' }}>
                  Stop Transfer
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {view === 'send' && (
        <div className="card">
          <button className="btn btn-neutral mb-4" onClick={goBack} style={{ width: 'auto' }} disabled={sending}>
            <ArrowLeft size={20} /> Back
          </button>

          <div className="text-center mb-4">
            <div className="status-badge">
              <div className={`blob ${status === 'connected' ? 'green' : status === 'disconnected' ? 'pink' : 'yellow'}`}></div>
              {status === 'disconnected' ? 'Needs connection' :
                status === 'connecting' ? 'Connecting...' :
                  'Connected & Encrypted (AES-GCM)'}
            </div>
          </div>

          {status !== 'connected' ? (
            <form onSubmit={connectToReceiver}>
              <div className="input-group">
                <label className="input-label">ENTER RECEIVER CODE</label>
                <input
                  type="text"
                  className="input-field"
                  placeholder="XXXXXX"
                  maxLength={6}
                  value={code}
                  onChange={(e) => setCode(e.target.value.toUpperCase())}
                  autoComplete="off"
                />
              </div>
              <button type="submit" className="btn btn-secondary" disabled={status === 'connecting' || code.length !== 6}>
                {status === 'connecting' ? <Loader className="spin" size={24} /> : <Hash size={24} />}
                Connect
              </button>
            </form>
          ) : (
            <div>
              <div className="file-drop" onClick={() => !sending && document.getElementById('file-upload').click()} style={{ opacity: sending ? 0.6 : 1, cursor: sending ? 'not-allowed' : 'pointer' }}>
                <FileUp size={48} style={{ margin: '0 auto', marginBottom: '1rem' }} />
                <h3 style={{ fontWeight: 800, fontSize: '1.2rem' }}>{sending ? 'Sending files...' : 'Click to select multiple files'}</h3>
                <input
                  id="file-upload"
                  type="file"
                  multiple
                  style={{ display: 'none' }}
                  onChange={handleFileSelect}
                  disabled={sending}
                />
              </div>

              {files.length > 0 && (
                <div className="file-list mb-4" style={{ maxHeight: '200px', overflowY: 'auto', border: '2px solid #111', borderRadius: '8px', padding: '0.5rem' }}>
                  {files.map((file, idx) => (
                    <div className="file-item" key={idx} style={{ marginBottom: '0.5rem' }}>
                      <span className="file-name" title={file.name}>{file.name}</span>
                      <span style={{ fontWeight: 800 }}>{(file.size / 1024 / 1024).toFixed(2)} MB</span>
                    </div>
                  ))}
                </div>
              )}

              {progress > 0 && (
                <div className="progress-container mb-4">
                  <div className="progress-bar" style={{ width: `${progress}%` }}></div>
                  <span className="progress-text">{progress}%</span>
                </div>
              )}

              <button className="btn btn-primary mb-2" onClick={sendFiles} disabled={files.length === 0 || sending}>
                {sending ? <Loader className="spin" size={24} /> : <UploadCloud size={24} />}
                {sending ? 'Sending...' : `Send ${files.length} File${files.length > 1 ? 's' : ''}`}
              </button>

              {sending && (
                <button className="btn btn-neutral" onClick={cancelTransfer} style={{ width: '100%', borderColor: '#ff4b91', color: '#ff4b91' }}>
                  Stop Transfer
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
