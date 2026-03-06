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
  const [forceRelay, setForceRelay] = useState(false); // Force TURN for impossible NATs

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
      sdpSemantics: 'unified-plan',
      bundlePolicy: 'max-compat',
      iceTransportPolicy: forceRelay ? 'relay' : 'all' // FORCE RELAY if enabled
    },
    debug: 1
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
            const fileStream = streamSaver.createWriteStream(data.filename, {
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
          if (fileWriterRef.current) {
            try {
              const u8 = new Uint8Array(data.data);
              await fileWriterRef.current.write(u8);
              // CRITICAL: Send ACK after writing
              connection.send({ type: 'chunk_ack', index: data.index });
            } catch (e) {
              console.error("Write error:", e);
            }
          }
          if (metaRef.current) {
            const perc = Math.floor(((data.index + 1) / metaRef.current.totalChunks) * 100);
            setProgress(perc);
          }
        } else if (data.type === 'file_end') {
          setProgress(100);
          if (fileWriterRef.current) {
            try {
              await fileWriterRef.current.close();
            } catch (e) {
              console.error("Close error:", e);
            }
            fileWriterRef.current = null;
          }
          toast.success(`${metaRef.current?.name} received!`);
          setReceivingFileMeta(null);
          metaRef.current = null;
          connection.send({ type: 'file_end_ack' });
          setTimeout(() => setProgress(0), 500);
        }
      });

      connection.on('close', () => {
        setStatus('waiting');
        setConn(null);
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

      const handleFail = (err) => {
        console.error('Bridge failed:', err);
        // If it failed without relay, suggest turning it on
        if (!forceRelay) {
          toast.error('Direct connection failed. Auto-enabling Relay Mode...');
          setForceRelay(true);
        } else {
          toast.error('Relay bridge is also stuck. Please restart both devices.');
        }

        if (connection) connection.close();
        if (p) p.destroy();
        setPeer(null);
        setConn(null);
        setStatus('disconnected');
        setTimeout(() => initPeer(), 500);
      };

      connection.on('error', handleFail);

      const timeoutId = setTimeout(() => {
        if (!connection.open) {
          handleFail('Ghost Connection Timeout');
        }
      }, 15000);

      connection.on('open', () => {
        clearTimeout(timeoutId);
        setConn(connection);
        setStatus('connected');
        toast.success('Connected to receiver!');

        // Setup ACK listener
        connection.on('data', (data) => {
          if (data.type === 'chunk_ack' || data.type === 'meta_ack' || data.type === 'file_end_ack') {
            if (ackPromiseRef.current) ackPromiseRef.current();
          }
        });
      });

      connection.on('close', () => {
        setConn(null);
        setStatus('disconnected');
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

    setProgress(0);

    for (let currentChunk = 0; currentChunk < totalChunks; currentChunk++) {
      const start = currentChunk * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, file.size);
      const slice = file.slice(start, end);

      // Read data
      const arrayBuffer = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = (e) => resolve(e.target.result);
        reader.readAsArrayBuffer(slice);
      });

      // Send chunk
      conn.send({
        type: 'file_chunk',
        index: currentChunk,
        data: arrayBuffer
      });

      // CRITICAL: Wait for WRITTEN acknowledgement
      await waitForAck();

      setProgress(Math.floor(((currentChunk + 1) / totalChunks) * 100));
    }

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
      toast.error('File transfer interrupted');
    } finally {
      setSending(false);
      setProgress(0);
      setFiles([]);
    }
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

  const resetSignal = () => {
    toast('Resetting signal identity...');
    initPeer();
  };

  return (
    <div className="container">
      <Toaster position="top-center" />

      <header className="header">
        <h1 className="title">BoredShare</h1><br />
        <span className="subtitle">P2P File Magic. No Servers.</span>
      </header>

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
                  textShadow: '2px 2px 0 #fff'
                }}>
                {code || '......'}
              </div>
            </div>

            {receivingFileMeta && (
              <div className="mt-4" style={{ textAlign: 'left', border: '2px solid #111', padding: '1rem', borderRadius: '8px', backgroundColor: '#fff' }}>
                <p><strong>Incoming:</strong> {receivingFileMeta.name}</p>
                <p><strong>Size:</strong> {(receivingFileMeta.size / 1024 / 1024).toFixed(2)} MB</p>
                <div className="progress-container">
                  <div className="progress-bar" style={{ width: `${progress}%` }}></div>
                  <span className="progress-text">{progress}%</span>
                </div>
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
                  'Connected & Ready!'}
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

              <div style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', opacity: 0.8 }}>
                <input
                  type="checkbox"
                  id="relay-toggle"
                  checked={forceRelay}
                  onChange={(e) => setForceRelay(e.target.checked)}
                  style={{ width: '18px', height: '18px' }}
                />
                <label htmlFor="relay-toggle" style={{ fontWeight: 600, fontSize: '0.85rem' }}>
                  Mobile Data Mode (Force Relay)
                </label>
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

              <button className="btn btn-primary" onClick={sendFiles} disabled={files.length === 0 || sending}>
                {sending ? <Loader className="spin" size={24} /> : <UploadCloud size={24} />}
                {sending ? 'Sending...' : `Send ${files.length} File${files.length > 1 ? 's' : ''}`}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
