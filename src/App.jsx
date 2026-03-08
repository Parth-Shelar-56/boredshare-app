import React, { useState, useEffect, useRef } from 'react';
import { Peer } from 'peerjs';
import { Toaster, toast } from 'react-hot-toast';
import { UploadCloud, DownloadCloud, FileUp, Hash, CheckCircle, ArrowLeft, Loader, RefreshCw, X, Clock, Trash2, Shield, FolderLock, Plus, Zap } from 'lucide-react';
import streamSaver from 'streamsaver';

const CHUNK_SIZE = 128 * 1024; // 128 KB for faster transfers
const VAULT_KEY = 'boredshare_vault';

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
  const [history, setHistory] = useState(() => {
    const saved = localStorage.getItem('boredshare_history');
    return saved ? JSON.parse(saved) : [];
  });
  const [vaultFiles, setVaultFiles] = useState([]);
  const [remoteVault, setRemoteVault] = useState([]);
  const [syncing, setSyncing] = useState(false);
  const [pendingConn, setPendingConn] = useState(null); // For secure authorization
  const [securityHash, setSecurityHash] = useState(''); // E2EE verification
  const cancelRef = useRef(false);

  // Refs for reliable closure access in data channel events
  const metaRef = useRef(null);
  const fileWriterRef = useRef(null);
  const ackPromiseRef = useRef(null);

  useEffect(() => {
    localStorage.setItem('boredshare_history', JSON.stringify(history));
  }, [history]);

  // Peer configuration optimized for Global Cross-Network (LTE/5G to WiFi)
  const peerConfig = {
    host: '0.peerjs.com',
    port: 443,
    secure: true,
    path: '/',
    pingInterval: 5000,
    config: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun2.l.google.com:19302' },
        { urls: 'stun:global.stun.twilio.com:3478' },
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
        },
        {
          urls: 'turn:relay.metered.ca:80',
          username: 'openrelayproject',
          credential: 'openrelayproject'
        },
        {
          urls: 'turn:relay.metered.ca:443',
          username: 'openrelayproject',
          credential: 'openrelayproject'
        },
        {
          urls: 'turn:relay.metered.ca:443?transport=tcp',
          username: 'openrelayproject',
          credential: 'openrelayproject'
        },
        {
          urls: 'turn:turn.anyfirewall.com:443',
          username: 'anyfirewall',
          credential: 'anyfirewall'
        }
      ],
      iceCandidatePoolSize: 10,
      iceTransportPolicy: 'all',
      sdpSemantics: 'unified-plan'
    },
    debug: 1,
    reliable: true
  };

  useEffect(() => {
    if (view === 'home' && !peer) {
      initPeer();
    }
  }, [view]);

  const initPeer = () => {
    if (peer) peer.destroy();

    const newPeer = new Peer(peerConfig);

    newPeer.on('open', (id) => {
      console.log('Signal established:', id);
      const hb = setInterval(() => {
        if (newPeer.socket && newPeer.socket._open) {
          newPeer.socket.send({ type: 'HEARTBEAT' });
        }
      }, 4000);
      newPeer.on('close', () => clearInterval(hb));
      newPeer.on('disconnected', () => clearInterval(hb));
    });

    newPeer.on('error', (err) => {
      console.error('Global Peer Error:', err);
      if (err.type === 'peer-unavailable') {
        toast.error('Receiver is offline or code is wrong.');
      } else if (err.type === 'network') {
        toast.error('Signaling bridge failed. Check your internet.');
      }
    });

    newPeer.on('disconnected', () => {
      console.log('Peer disconnected from server, reconnecting...');
      newPeer.reconnect();
    });

    setPeer(newPeer);
    return newPeer;
  };

  const addToHistory = (file, type) => {
    const entry = {
      id: Date.now() + Math.random().toString(36).substr(2, 5),
      name: file.name || file,
      size: file.size,
      timestamp: new Date().toISOString(),
      type: type // 'sent' | 'received'
    };
    setHistory(prev => [entry, ...prev].slice(0, 50));
  };

  const clearHistory = () => {
    if (window.confirm('Clear all sharing logs?')) {
      setHistory([]);
    }
  };

  useEffect(() => {
    return () => {
      if (peer) peer.destroy();
    };
  }, [peer]);

  // --------------- VAULT LOGIC ---------------
  const addToVault = (e) => {
    const selectedFiles = Array.from(e.target.files);
    if (selectedFiles.length > 0) {
      setVaultFiles(prev => [...prev, ...selectedFiles]);
      toast.success(`${selectedFiles.length} file(s) added to your vault!`);
    }
  };

  const removeFromVault = (idx) => {
    setVaultFiles(prev => prev.filter((_, i) => i !== idx));
  };

  const shareVaultMetadata = () => {
    const activeConn = conn;
    if (!activeConn) return;
    const metadata = vaultFiles.map(f => ({
      name: f.name,
      size: f.size,
      type: f.type
    }));
    activeConn.send({ type: 'vault_sync', files: metadata });
  };

  const downloadFromRemoteVault = async (fileMeta) => {
    if (!conn) return toast.error('No peer connected');
    toast(`Requesting ${fileMeta.name}...`);
    conn.send({ type: 'vault_request', filename: fileMeta.name });
  };

  const generateSecurityHash = (targetCode) => {
    // SECURITY: Use the 6-digit code as a seed to ensure both sides generate the SAME hash
    // The code is the shared secret known by both parties
    const seed = targetCode.toUpperCase().trim();
    let hash = 0;
    for (let i = 0; i < seed.length; i++) {
      hash = ((hash << 5) - hash) + seed.charCodeAt(i);
      hash |= 0;
    }
    return Math.abs(hash).toString(16).toUpperCase().slice(0, 4);
  };

  const setupDataListeners = (connection) => {
    connection.on('data', async (data) => {
      console.log('Received:', data.type);

      if (data.type === 'auth_request') {
        // Receiver receives code from Sender
        setSecurityHash(data.code);
        setPendingConn(connection);
        return;
      }

      if (data.type === 'auth_response') {
        if (data.approved) {
          setConn(connection);
          setStatus('connected');
          toast.success('Authorized!', { id: 'auth-toast' });
        } else {
          toast.error('Connection Rejected');
          connection.close();
        }
        return;
      }
      console.log('Received data type:', data.type);

      if (data.type === 'vault_sync') {
        setRemoteVault(data.files);
        toast.success('Remote vault discovered!');
      } else if (data.type === 'vault_request') {
        const fileToShare = vaultFiles.find(f => f.name === data.filename);
        if (fileToShare) {
          toast(`Sharing ${fileToShare.name} from vault...`);
          sendSingleFile(fileToShare, connection);
        } else {
          toast.error('Requested file not found in vault');
        }
      } else if (data.type === 'metadata') {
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
        addToHistory({ name: metaRef.current.name, size: metaRef.current.size }, 'received');
        setReceivingFileMeta(null);
        metaRef.current = null;
        connection.send({ type: 'file_end_ack' });
        setTimeout(() => setProgress(0), 500);
      } else if (data.type === 'chunk_ack' || data.type === 'meta_ack' || data.type === 'file_end_ack') {
        if (ackPromiseRef.current) {
          ackPromiseRef.current();
        }
      } else if (data.type === 'cancel') {
        if (fileWriterRef.current) {
          fileWriterRef.current.abort();
          fileWriterRef.current = null;
        }
        setReceivingFileMeta(null);
        metaRef.current = null;
        setProgress(0);
        cancelRef.current = true;
        if (ackPromiseRef.current) ackPromiseRef.current();
        toast.error('Transfer stopped');
      } else if (data.type === 'ping') {
        // Just keep alive
      }
    });

    const pingInterval = setInterval(() => {
      if (connection.open) {
        connection.send({ type: 'ping' });
      } else {
        clearInterval(pingInterval);
      }
    }, 5000);

    connection.on('close', () => {
      clearInterval(pingInterval);
      setConn(null);
      setRemoteVault([]);
      setReceivingFileMeta(null);
      metaRef.current = null;
      setProgress(0);
      if (fileWriterRef.current) {
        fileWriterRef.current.abort();
        fileWriterRef.current = null;
      }
      toast('Connection closed');
      if (view === 'receive') setStatus('waiting');
      else setStatus('disconnected');
    });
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
      console.log('Receiver Peer ID: ' + id);
      setStatus('waiting');
      const hb = setInterval(() => {
        if (newPeer.socket && newPeer.socket._open) {
          newPeer.socket.send({ type: 'HEARTBEAT' });
        }
      }, 5000);
      newPeer.on('close', () => clearInterval(hb));
      newPeer.on('disconnected', () => clearInterval(hb));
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
      // Receiver side: Use our own code as the seed
      setupDataListeners(connection);
    });

    setPeer(newPeer);
  };

  // --------------- SENDER FLOW ---------------
  const handleSendFlow = () => {
    setView('send');
    setStatus('disconnected');
    // Refresh signal to ensure laptop is online
    initPeer();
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
        serialization: 'binary',
        // Cross-network stabilization
        connectionReplyTimeout: 20000,
        metadata: { sender: 'peerjs-manual-handshake' }
      });

      connection.on('open', () => {
        // Step 1: Ensure listeners are ready
        setupDataListeners(connection);

        // Step 2: Tiny delay to allow receiver to setup their listener
        setTimeout(() => {
          const authCode = Math.random().toString(36).substring(2, 6).toUpperCase();
          setSecurityHash(authCode);

          connection.send({
            type: 'auth_request',
            device: 'Laptop/PC',
            code: authCode
          });

          setStatus('awaiting-auth');
          toast.dismiss('auth-toast');
          toast.loading(`Confirm Code on Phone: ${authCode}`, { id: 'auth-toast' });
        }, 800);
      });

      connection.on('error', (err) => {
        console.error('Data Channel Error:', err);
        toast.error('Connection timed out. Try again.');
        setStatus('disconnected');
      });


      const handleFail = (err) => {
        console.error('Connection failed:', err);
        toast.error('Bridge failed. Try turning off VPN or Ad-blocker. If on WiFi/4G cross-network, try same network.', { duration: 6000 });
        setStatus('disconnected');
      };

      connection.on('error', handleFail);

      setTimeout(() => {
        if (status === 'connecting') {
          handleFail('Signaling Timeout. The receiver might be unreachable on this network.');
        }
      }, 25000);
    };

    if (!peer || peer.destroyed) {
      const p = initPeer();
      p.on('open', () => {
        toast('Registering with relay...', { icon: '📡' });
        setTimeout(() => startConnection(p), 1500);
      });
    } else if (!peer.open) {
      peer.reconnect();
      peer.once('open', () => {
        toast('Refined connection...', { icon: '📡' });
        setTimeout(() => startConnection(peer), 1500);
      });
    } else {
      startConnection(peer);
    }
  };

  const handleFileSelect = (e) => {
    const selectedFiles = Array.from(e.target.files);
    if (selectedFiles.length > 0) {
      setFiles((prev) => [...prev, ...selectedFiles]);
    }
  };

  const removeFile = (index) => {
    setFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const waitForAck = () => {
    return new Promise((resolve) => {
      ackPromiseRef.current = resolve;
    });
  };

  const sendSingleFile = async (file, targetConn = conn) => {
    if (!targetConn) return toast.error('No connection for file transfer');
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

    // Send metadata
    targetConn.send({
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
      const arrayBuffer = await slice.arrayBuffer();

      // Send chunk
      targetConn.send({
        type: 'file_chunk',
        index: currentChunk,
        data: arrayBuffer
      });

      // CRITICAL: Wait for WRITTEN acknowledgement
      await waitForAck();
      if (cancelRef.current) throw new Error('CANCELLED');

      setProgress(Math.floor(((currentChunk + 1) / totalChunks) * 100));
    }

    if (cancelRef.current) throw new Error('CANCELLED');
    targetConn.send({ type: 'file_end' });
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
        addToHistory(file, 'sent');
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
    setCode('');
    setFiles([]);
    setProgress(0);
    setRemoteVault([]);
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

      {pendingConn && (
        <div className="security-overlay" style={{
          position: 'fixed', top: 0, left: 0, width: '100%', height: '100%',
          backgroundColor: 'rgba(0,0,0,0.92)', zIndex: 9999, display: 'flex',
          alignItems: 'center', justifyContent: 'center', padding: '1.5rem'
        }}>
          <div className="card auth-modal" style={{
            maxWidth: '380px',
            width: '100%',
            border: '4px solid #111',
            padding: '2rem',
            backgroundColor: '#FDFCF8',
            boxShadow: '10px 10px 0px #FF6B9E'
          }}>
            <div className="text-center">
              <Shield size={48} style={{ color: '#FF6B9E', marginBottom: '1rem' }} />
              <h2 style={{ fontWeight: 900, fontSize: '1.5rem', marginBottom: '0.5rem' }}>AUTHORIZE?</h2>
              <p style={{ opacity: 0.8, fontSize: '0.9rem', marginBottom: '1.5rem' }}>Confirm this code matches your laptop:</p>

              <div style={{
                fontSize: '4rem', fontWeight: 900, letterSpacing: '8px',
                backgroundColor: '#111', color: '#E9FF70', padding: '1.5rem',
                borderRadius: '16px', marginBottom: '2rem',
                border: '4px solid #FF6B9E'
              }}>
                {securityHash}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <button className="btn btn-secondary" style={{ padding: '1rem' }} onClick={() => {
                  pendingConn.send({ type: 'auth_response', approved: true });
                  setConn(pendingConn);
                  setStatus('connected');
                  setPendingConn(null);
                  toast.success('Authorized!');
                }}>
                  <CheckCircle size={24} /> APPROVE
                </button>
                <button className="btn btn-neutral" style={{ padding: '1rem', borderColor: '#FF6B9E', color: '#FF6B9E' }} onClick={() => {
                  pendingConn.send({ type: 'auth_response', approved: false });
                  setPendingConn(null);
                  toast.error('Rejected');
                }}>
                  <X size={24} /> REJECT
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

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
          <div className="grid-2 mt-4">
            <button className="btn btn-neutral" onClick={() => setView('vault')} style={{ width: '100%', backgroundColor: '#E5F9F9' }}>
              <FolderLock size={24} />
              My Vault
            </button>
            <button className="btn btn-neutral" onClick={() => setView('history')} style={{ width: '100%', borderColor: '#111' }}>
              <Clock size={24} />
              Logs
            </button>
          </div>
        </div>
      )}

      {view === 'vault' && (
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem' }}>
            <button className="btn btn-neutral" onClick={() => setView('home')} style={{ width: 'auto', marginBottom: 0 }}>
              <ArrowLeft size={20} /> Back
            </button>
            <label className="btn btn-primary" style={{ width: 'auto', marginBottom: 0, cursor: 'pointer' }}>
              <Plus size={20} /> Add Files
              <input type="file" multiple hidden onChange={addToVault} />
            </label>
          </div>

          <div className="text-center mb-6">
            <h2 style={{ fontWeight: 800, fontSize: '1.8rem', textTransform: 'uppercase' }}>Secure Vault</h2>
            <p style={{ opacity: 0.7 }}>Files here are ready for superfast sharing.</p>
          </div>

          <div className="vault-list" style={{ maxHeight: '400px', overflowY: 'auto' }}>
            {vaultFiles.length === 0 ? (
              <div className="text-center py-8" style={{ border: '4px dashed #111', borderRadius: '16px', backgroundColor: '#eee' }}>
                <Shield size={48} style={{ margin: '0 auto 1rem', opacity: 0.3 }} />
                <p style={{ fontWeight: 600 }}>Your vault is empty</p>
              </div>
            ) : (
              vaultFiles.map((file, idx) => (
                <div key={idx} className="file-item" style={{ marginBottom: '0.75rem', backgroundColor: '#fff' }}>
                  <div style={{ display: 'flex', alignItems: 'center', flex: 1 }}>
                    <FolderLock size={20} style={{ marginRight: '0.75rem' }} />
                    <div style={{ overflow: 'hidden' }}>
                      <p style={{ fontWeight: 800, margin: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{file.name}</p>
                      <p style={{ margin: 0, fontSize: '0.7rem', opacity: 0.6 }}>{(file.size / 1024 / 1024).toFixed(2)} MB</p>
                    </div>
                  </div>
                  <button onClick={() => removeFromVault(idx)} style={{ background: 'none', border: 'none', color: '#ff4b91', cursor: 'pointer' }}>
                    <Trash2 size={18} />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {view === 'history' && (
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.5rem' }}>
            <button className="btn btn-neutral" onClick={() => setView('home')} style={{ width: 'auto', marginBottom: 0 }}>
              <ArrowLeft size={20} /> Back
            </button>
            <button className="btn btn-neutral" onClick={clearHistory} style={{ width: 'auto', marginBottom: 0, borderColor: '#ff4b91', color: '#ff4b91' }}>
              <Trash2 size={20} /> Clear
            </button>
          </div>

          <h2 style={{ fontWeight: 800, fontSize: '1.5rem', marginBottom: '1rem' }}>RECENT ACTIVITY</h2>

          <div className="history-list" style={{ maxHeight: '400px', overflowY: 'auto' }}>
            {history.length === 0 ? (
              <div className="text-center py-8" style={{ border: '2px dashed #ccc', borderRadius: '12px', color: '#666' }}>
                No recent activity logged.
              </div>
            ) : (
              history.map(item => (
                <div key={item.id} className="history-item" style={{
                  display: 'flex',
                  alignItems: 'center',
                  padding: '0.75rem',
                  border: '2px solid #111',
                  borderRadius: '12px',
                  marginBottom: '0.75rem',
                  backgroundColor: item.type === 'sent' ? '#E9FF70' : '#4ECDC4',
                  boxShadow: '4px 4px 0px #111'
                }}>
                  <div style={{
                    width: '40px',
                    height: '40px',
                    borderRadius: '50%',
                    backgroundColor: '#fff',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    border: '2px solid #111',
                    marginRight: '1rem'
                  }}>
                    {item.type === 'sent' ? <UploadCloud size={20} /> : <DownloadCloud size={20} />}
                  </div>
                  <div style={{ flex: 1, overflow: 'hidden' }}>
                    <p style={{ fontWeight: 800, margin: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.name}</p>
                    <p style={{ margin: 0, fontSize: '0.8rem', opacity: 0.8 }}>
                      {(item.size / 1024 / 1024).toFixed(2)} MB • {new Date(item.timestamp).toLocaleString()}
                    </p>
                  </div>
                </div>
              ))
            )}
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
              <RefreshCw
                size={14}
                style={{ marginLeft: '10px', cursor: 'pointer', verticalAlign: 'middle' }}
                onClick={() => handleReceiveFlow()}
                title="Reset Receive ID"
              />
            </div>

            {status === 'connected' && (
              <div className="mb-4" style={{
                display: 'inline-flex', alignItems: 'center', gap: '8px',
                backgroundColor: '#111', color: '#E9FF70', padding: '4px 12px',
                borderRadius: '8px', fontWeight: 900, fontSize: '0.9rem'
              }}>
                <Shield size={14} /> VERIFIED: {securityHash}
              </div>
            )}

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
                <div className="progress-container mb-4">
                  <div className="progress-bar" style={{ width: `${progress}%` }}></div>
                  <span className="progress-text">{progress}%</span>
                </div>
                <button className="btn btn-neutral" onClick={cancelTransfer} style={{ width: '100%', borderColor: '#ff4b91', color: '#ff4b91' }}>
                  Stop Transfer
                </button>
              </div>
            )}

            {status === 'connected' && (
              <div className="mt-8">
                <div style={{ display: 'flex', gap: '1rem', marginBottom: '1rem' }}>
                  <button className="btn btn-primary" onClick={shareVaultMetadata} style={{ flex: 1, backgroundColor: '#06D6A0' }}>
                    <Zap size={20} /> Sync Vault
                  </button>
                </div>

                {remoteVault.length > 0 && (
                  <div className="card" style={{ textAlign: 'left', border: '3px solid #111', boxShadow: '4px 4px 0 #111' }}>
                    <h3 style={{ fontWeight: 800, marginBottom: '1rem' }}>SENDER'S VAULT</h3>
                    {remoteVault.map((file, idx) => (
                      <div key={idx} className="file-item" style={{ marginBottom: '0.5rem' }}>
                        <span className="file-name">{file.name}</span>
                        <button className="btn btn-neutral" onClick={() => downloadFromRemoteVault(file)} style={{ width: 'auto', padding: '0.4rem 0.8rem', fontSize: '0.8rem' }}>
                          <DownloadCloud size={14} /> Get
                        </button>
                      </div>
                    ))}
                  </div>
                )}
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
                  status === 'awaiting-auth' ? 'Verifying Security...' :
                    'Connected & Ready!'}
            </div>
            {(status === 'connected' || status === 'awaiting-auth') && (
              <div className="mb-4" style={{
                display: 'inline-flex', alignItems: 'center', gap: '8px',
                backgroundColor: '#111', color: '#E9FF70', padding: '6px 16px',
                borderRadius: '8px', fontWeight: 900, fontSize: '1.1rem',
                border: '2px solid #111', boxShadow: '4px 4px 0 rgba(0,0,0,0.1)'
              }}>
                <Shield size={16} /> {status === 'awaiting-auth' ? 'CONFIRM CODE ON PHONE:' : 'VERIFIED:'} {securityHash}
              </div>
            )}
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
                    <div className="file-item" key={idx} style={{ marginBottom: '0.5rem', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div style={{ display: 'flex', alignItems: 'center', flex: 1, overflow: 'hidden' }}>
                        <span className="file-name" title={file.name} style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{file.name}</span>
                        <span style={{ fontWeight: 800, marginLeft: '0.5rem', fontSize: '0.8rem', opacity: 0.7 }}>{(file.size / 1024 / 1024).toFixed(2)} MB</span>
                      </div>
                      {!sending && (
                        <button
                          onClick={() => removeFile(idx)}
                          style={{
                            background: 'none',
                            border: 'none',
                            cursor: 'pointer',
                            color: '#ff4b91',
                            padding: '4px',
                            display: 'flex',
                            alignItems: 'center'
                          }}
                        >
                          <X size={16} strokeWidth={3} />
                        </button>
                      )}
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

              {status === 'connected' && (
                <div className="mt-8" style={{ textAlign: 'left' }}>
                  <div style={{ display: 'flex', gap: '1rem', marginBottom: '1rem' }}>
                    <button className="btn btn-secondary" onClick={shareVaultMetadata} style={{ flex: 1 }}>
                      <Zap size={20} /> Share My Vault
                    </button>
                  </div>

                  {remoteVault.length > 0 && (
                    <div className="card" style={{ padding: '1rem', border: '3px solid #111', boxShadow: '4px 4px 0 #111', backgroundColor: '#4ECDC4' }}>
                      <h3 style={{ fontWeight: 800, marginBottom: '1rem', color: '#fff', textShadow: '2px 2px 0 #111' }}>RECEIVER'S VAULT</h3>
                      {remoteVault.map((file, idx) => (
                        <div key={idx} className="file-item" style={{ marginBottom: '0.5rem', backgroundColor: '#fff' }}>
                          <span className="file-name" style={{ color: '#111' }}>{file.name}</span>
                          <button className="btn btn-neutral" onClick={() => downloadFromRemoteVault(file)} style={{ width: 'auto', padding: '0.4rem 0.8rem', fontSize: '0.8rem', boxShadow: '2px 2px 0 #111' }}>
                            <DownloadCloud size={14} /> Pull
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
