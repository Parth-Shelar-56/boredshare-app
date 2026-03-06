import React, { useState, useEffect, useRef } from 'react';
import { Peer } from 'peerjs';
import { Toaster, toast } from 'react-hot-toast';
import { UploadCloud, DownloadCloud, FileUp, Hash, CheckCircle, ArrowLeft, Loader } from 'lucide-react';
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
  const [status, setStatus] = useState('disconnected'); // disconnected | connecting | connected
  const [files, setFiles] = useState([]);
  const [progress, setProgress] = useState(0);
  const [receivingFileMeta, setReceivingFileMeta] = useState(null);
  const [sending, setSending] = useState(false);

  // Refs for reliable closure access in data channel events
  const metaRef = useRef(null);
  const fileWriterRef = useRef(null);

  useEffect(() => {
    return () => {
      if (peer) {
        peer.destroy();
      }
    };
  }, [peer]);

  // Peer configuration optimized for Global Cross-Network (LTE/5G to WiFi)
  const peerConfig = {
    host: '0.peerjs.com',
    port: 443,
    secure: true,
    pingInterval: 3000, // Very aggressive heartbeat to keep Mobile 5G connections alive
    config: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun2.l.google.com:19302' },
        { urls: 'stun:stun3.l.google.com:19302' },
        { urls: 'stun:stun4.l.google.com:19302' },
        // Expanded TURN servers for tricky Symmetric NATs on 5G/LTE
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

  // --------------- RECEIVER FLOW ---------------
  const handleReceiveFlow = () => {
    const newCode = generateCode();
    setCode(newCode);
    setView('receive');
    setStatus('connecting');

    const newPeer = new Peer(`boredshare-${newCode}`, peerConfig);

    newPeer.on('open', (id) => {
      console.log('My peer ID is: ' + id);
      setStatus('waiting');
    });

    newPeer.on('error', (err) => {
      console.error(err);
      toast.error('Connection error: ' + err.type);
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
          toast.success(`Receiving ${data.filename}...`);

          try {
            // Initiate StreamSaver file download stream
            const fileStream = streamSaver.createWriteStream(data.filename, {
              size: data.size
            });
            fileWriterRef.current = fileStream.getWriter();
          } catch (e) {
            console.error("StreamSaver error:", e);
            toast.error("Failed to start stream");
          }
        } else if (data.type === 'file_chunk') {
          if (fileWriterRef.current) {
            try {
              // Always write binary array buffers explicitly as Uint8Array
              const u8 = new Uint8Array(data.data);
              await fileWriterRef.current.write(u8);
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
          // Keep progress at 100 for a moment then reset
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
    if (view !== 'send') setView('send');
    setStatus('disconnected');

    const newPeer = new Peer(peerConfig);

    newPeer.on('open', (id) => {
      console.log('Sender ID: ' + id);
    });

    newPeer.on('error', (err) => {
      toast.error('Error: ' + err.type);
      setStatus('disconnected');
    });

    setPeer(newPeer);
  };

  const connectToReceiver = (e) => {
    e.preventDefault();
    if (!code || code.length !== 6) return toast.error('Enter a valid 6-digit code');

    setStatus('connecting');

    // Create a helper to initiate the connection
    const startConnection = (p) => {
      const targetId = `boredshare-${code.toUpperCase()}`;
      console.log('Attempting to connect to:', targetId);

      const connection = p.connect(targetId, {
        reliable: true,
        serialization: 'binary'
      });

      connection.on('open', () => {
        setConn(connection);
        setStatus('connected');
        toast.success('Connected to receiver!');
      });

      const handleFail = (err) => {
        console.error('Connection failed:', err);
        toast.error('Connection failed. Retrying...');
        setStatus('disconnected');
      };

      connection.on('error', handleFail);

      // PeerJS sometimes doesn't fire error on connection timeout
      setTimeout(() => {
        if (status === 'connecting') {
          handleFail('Timeout');
        }
      }, 15000);

      connection.on('close', () => {
        setConn(null);
        setStatus('disconnected');
        toast('Receiver closed connection');
      });
    };

    if (!peer || peer.destroyed) {
      const newPeer = new Peer(peerConfig);
      setPeer(newPeer);
      newPeer.on('open', () => startConnection(newPeer));
      newPeer.on('error', (err) => {
        toast.error('Local Peer Error: ' + err.type);
        setStatus('disconnected');
      });
    } else if (!peer.open) {
      toast('Waking up signal... please try again in 2 seconds');
      peer.reconnect();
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

  const sendSingleFile = (file) => {
    return new Promise((resolve, reject) => {
      const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

      conn.send({
        type: 'metadata',
        filename: file.name,
        filetype: file.type || 'application/octet-stream',
        size: file.size,
        chunks: totalChunks
      });

      let currentChunk = 0;
      setProgress(0);

      const reader = new FileReader();

      const readNextChunk = () => {
        const start = currentChunk * CHUNK_SIZE;
        const end = Math.min(start + CHUNK_SIZE, file.size);
        const slice = file.slice(start, end);
        reader.readAsArrayBuffer(slice);
      };

      reader.onload = (e) => {
        conn.send({
          type: 'file_chunk',
          index: currentChunk,
          data: e.target.result
        });
        currentChunk++;

        setProgress(Math.floor((currentChunk / totalChunks) * 100));

        if (currentChunk < totalChunks) {
          setTimeout(readNextChunk, 0);
        } else {
          conn.send({ type: 'file_end' });
          resolve();
        }
      };

      reader.onerror = (e) => {
        reject(new Error("Error reading file"));
      }

      readNextChunk();
    });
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
      console.error(err);
      toast.error(err.message || 'Error sending files');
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

  return (
    <div className="container">
      <Toaster position="top-center" toastOptions={{
        style: {
          border: '2px solid #111',
          boxShadow: '4px 4px 0px #111',
          borderRadius: '8px',
          fontFamily: 'Outfit, sans-serif',
          fontWeight: 600
        }
      }} />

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
          <div className="text-center mt-4">
            <p style={{ fontWeight: 600 }}>Sharing files offline using pure WebRTC</p>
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
              <div className={`blob ${status === 'connected' ? 'green' : status === 'waiting' ? 'yellow' : 'pink'}`}></div>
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
