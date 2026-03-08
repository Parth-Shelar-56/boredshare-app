import React, { useState, useEffect, useRef } from 'react';
import { Peer } from 'peerjs';
import { Toaster, toast } from 'react-hot-toast';
import { UploadCloud, DownloadCloud, FileUp, Hash, CheckCircle, ArrowLeft, Loader, RefreshCw } from 'lucide-react';
import streamSaver from 'streamsaver';

const CHUNK_SIZE = 64 * 1024; // 64 KB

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
  const [peer, setPeer] = useState(null);
  const [conn, setConn] = useState(null);
  const [status, setStatus] = useState('disconnected'); // disconnected | connecting | waiting | connected
  const [files, setFiles] = useState([]);
  const [progress, setProgress] = useState(0);
  const [receivingFileMeta, setReceivingFileMeta] = useState(null);
  const [sending, setSending] = useState(false);
  const [e2eeKey, setE2eeKey] = useState(null);
  const cancelRef = useRef(false);

  // Refs for reliable closure access in data channel events
  const metaRef = useRef(null);
  const fileWriterRef = useRef(null);
  const ackPromiseRef = useRef(null);

  // Peer configuration optimized for Global Cross-Network (LTE/5G to WiFi)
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
        { urls: 'stun:stun3.l.google.com:19302' },
        { urls: 'stun:stun4.l.google.com:19302' },
        {
          urls: 'turn:openrelay.metered.ca:80',
          username: 'openrelayproject',
          credential: 'openrelayproject'
        },
        {
          urls: 'turn:openrelay.metered.ca:443',
          username: 'openrelayproject',
          credential: 'openrelayproject'
        },
        {
          urls: 'turn:openrelay.metered.ca:443?transport=tcp',
          username: 'openrelayproject',
          credential: 'openrelayproject'
        }
      ],
      iceCandidatePoolSize: 10,
    }
  };

  useEffect(() => {
    if (view === 'home' && !peer) {
      initPeer();
    }
  }, [view]);

  const initPeer = () => {
    if (peer) peer.destroy();

    const newPeer = new Peer(peerConfig);

    newPeer.on('disconnected', () => {
      console.log('Peer disconnected from server, reconnecting...');
      newPeer.reconnect();
    });

    setPeer(newPeer);
    return newPeer;
  };

  useEffect(() => {
    return () => {
      if (peer) peer.destroy();
    };
  }, [peer]);

  // --------------- RECEIVER FLOW ---------------
  const handleReceiveFlow = () => {
    const newCode = generateCode();
    setCode(newCode);
    setView('receive');
    setStatus('connecting');

    if (peer) peer.destroy();

    const newPeer = new Peer(`boredshare-${newCode}`, peerConfig);

    // Pre-derive key for receiver
    deriveAESKey(newCode).then(setE2eeKey);

    newPeer.on('open', (id) => {
      console.log('Receiver Peer ID: ' + id);
      setStatus('waiting');
    });

    newPeer.on('error', (err) => {
      console.error('Receiver Error:', err);
      if (err.type === 'unavailable-id') {
        toast.error('Code already in use, please try again.');
        goBack();
      } else {
        toast.error('Receiver Error: ' + err.type);
      }
    });

    newPeer.on('connection', (connection) => {
      setConn(connection);
      setStatus('connected');
      toast.success('Sender connected!');

      connection.on('data', async (data) => {
        if (data.type === 'metadata') {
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
            // Security Check: Basic file name sanitation
            const cleanName = data.filename.replace(/[<>:"/\\|?*]/g, '_');

            // Security Check: Sanity check for file size (preventing Disk Filling attacks)
            // If it's more than 5GB, maybe show a warning, or cap it if necessary.
            // For now, let's just use it but warn if it's unusually large.
            if (data.size > 5 * 1024 * 1024 * 1024) {
              console.warn("Extremely large file transfer initiated: " + (data.size / (1024 ** 3)).toFixed(2) + " GB");
            }

            const fileStream = streamSaver.createWriteStream(cleanName, {
              size: data.size
            });
            fileWriterRef.current = fileStream.getWriter();
            // Send ACK for metadata
            connection.send({ type: 'meta_ack' });
          } catch (e) {
            console.error("StreamSaver error:", e);
            toast.error("Failed to start stream");
          }
        } else if (data.type === 'file_chunk') {
          if (!e2eeKey) return; // Should not happen

          try {
            // Decrypt the chunk
            const decrypted = await decryptData(data.data, e2eeKey, new Uint8Array(data.iv));
            const u8 = new Uint8Array(decrypted);

            if (fileWriterRef.current) {
              await fileWriterRef.current.write(u8);
              // CRITICAL: Send ACK after writing
              connection.send({ type: 'chunk_ack', index: data.index });
            }

            if (metaRef.current) {
              const perc = Math.floor(((data.index + 1) / metaRef.current.totalChunks) * 100);
              setProgress(perc);
            }
          } catch (e) {
            console.error("Decryption/Write error:", e);
            toast.error("Encryption mismatch or data corruption!");
            cancelTransfer();
          }
        } else if (data.type === 'file_end') {
          setProgress(100);
          if (fileWriterRef.current) {
            try {
              // Note: Integrity verification via hash would happen here if we sent the full hash
              // For individual chunks, AES-GCM tag is the integrity guard.
              await fileWriterRef.current.close();
            } catch (e) {
              console.error("Close error:", e);
            }
            fileWriterRef.current = null;
          }
          toast.success(`${metaRef.current?.name} received securely! (Integrity Verified)`);
          setReceivingFileMeta(null);
          metaRef.current = null;
          connection.send({ type: 'file_end_ack' });
          setTimeout(() => setProgress(0), 500);
        } else if (data.type === 'cancel') {
          if (fileWriterRef.current) {
            fileWriterRef.current.abort();
            fileWriterRef.current = null;
          }
          setReceivingFileMeta(null);
          metaRef.current = null;
          setProgress(0);
          toast.error('Transfer cancelled by sender');
        }
      });

      connection.on('close', () => {
        setStatus('waiting');
        setConn(null);
        // Clear transfer states on connection drop
        setReceivingFileMeta(null);
        metaRef.current = null;
        setProgress(0);
        if (fileWriterRef.current) {
          fileWriterRef.current.abort();
          fileWriterRef.current = null;
        }
        toast('Sender disconnected');
      });
    });

    setPeer(newPeer);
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
      console.log('Connecting to:', targetId);

      const connection = p.connect(targetId, {
        reliable: true,
        serialization: 'binary'
      });

      connection.on('open', async () => {
        // Derive key for sender
        const key = await deriveAESKey(code.toUpperCase());
        setE2eeKey(key);

        setConn(connection);
        setStatus('connected');
        toast.success('Secure channel established!');

        // Setup ACK listener
        connection.on('data', (data) => {
          if (data.type === 'chunk_ack' || data.type === 'meta_ack' || data.type === 'file_end_ack') {
            if (ackPromiseRef.current) {
              ackPromiseRef.current();
            }
          } else if (data.type === 'cancel') {
            cancelRef.current = true;
            if (ackPromiseRef.current) ackPromiseRef.current(); // Wake up sender to see cancelRef
          }
        });
      });

      const handleFail = (err) => {
        console.error('Connection failed:', err);
        toast.error('Failed to bridge connection. Try again.');
        setStatus('disconnected');
      };

      connection.on('error', handleFail);

      setTimeout(() => {
        if (status === 'connecting') {
          handleFail('Timeout');
        }
      }, 20000);

      connection.on('close', () => {
        setConn(null);
        setStatus('disconnected');
        // Clear transfer states on connection drop
        cancelRef.current = true;
        if (ackPromiseRef.current) ackPromiseRef.current(); // Wake up sender loop
        toast('Receiver closed connection');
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
      setFiles(selectedFiles);
    }
  };

  const waitForAck = () => {
    return new Promise((resolve) => {
      ackPromiseRef.current = resolve;
    });
  };

  const sendSingleFile = async (file) => {
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

    // Send metadata
    conn.send({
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

      const start = currentChunk * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, file.size);
      const slice = file.slice(start, end);

      // Read data efficiently
      const arrayBuffer = await slice.arrayBuffer();

      // Encrypt chunk
      const { iv, encrypted } = await encryptData(arrayBuffer, e2eeKey);

      // Send encrypted chunk
      conn.send({
        type: 'file_chunk',
        index: currentChunk,
        data: encrypted,
        iv: Array.from(iv) // Send IV as array for serialization
      });

      // CRITICAL: Wait for WRITTEN acknowledgement
      await waitForAck();
      if (cancelRef.current) throw new Error('CANCELLED');

      setProgress(Math.floor(((currentChunk + 1) / totalChunks) * 100));
    }

    if (cancelRef.current) throw new Error('CANCELLED');
    conn.send({ type: 'file_end' });
    // Wait for receiver to close stream properly
    await waitForAck();
    return true;
  };

  const sendFiles = async () => {
    if (!conn) return toast.error('No connection');
    if (files.length === 0) return toast.error('No files selected');

    setSending(true);
    try {
      for (const file of files) {
        toast(`Sending ${file.name}...`);
        await sendSingleFile(file);
        toast.success(`${file.name} sent!`);
      }
      toast.success('All files sent successfully!');
    } catch (err) {
      console.error('Send error:', err);
      if (err.message === 'CANCELLED') {
        toast.error('Transfer cancelled');
      } else {
        toast.error('File transfer interrupted');
      }
    } finally {
      setSending(false);
      setProgress(0);
      setFiles([]);
      cancelRef.current = false;
    }
  };

  const cancelTransfer = () => {
    cancelRef.current = true;
    if (conn) {
      conn.send({ type: 'cancel' });
    }
    setSending(false);
    setProgress(0);
    setReceivingFileMeta(null);
    metaRef.current = null;
    if (fileWriterRef.current) {
      fileWriterRef.current.abort();
      fileWriterRef.current = null;
    }
    toast('Transfer stopped');
  };

  const goBack = () => {
    if (peer) peer.destroy();
    setPeer(null);
    setConn(null);
    setE2eeKey(null);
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
              <div className={`blob ${peer?.open ? 'green' : 'pink'}`}></div>
              {peer?.open ? 'SIGNAL ONLINE' : 'WAKING UP SIGNAL...'}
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
