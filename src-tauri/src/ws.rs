// 本地 WebSocket 广播服务：127.0.0.1 随机端口，WebView 连接 ws://127.0.0.1:<port>/ws?serial=xxx 接收视频包与状态事件
use crate::mirror::{MirrorManager, ServerMsg};
use futures_util::{SinkExt, StreamExt};
use std::sync::{Arc, Mutex};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::Message;

struct Cb(Arc<Mutex<Option<String>>>);

impl tokio_tungstenite::tungstenite::handshake::server::Callback for Cb {
    fn on_request(self, request: &Request, response: Response) -> Result<Response, ErrorResponse> {
        if let Some(q) = request.uri().query() {
            for kv in q.split('&') {
                let mut it = kv.splitn(2, '=');
                let k = it.next().unwrap_or("");
                let v = it.next().unwrap_or("");
                if k == "serial" {
                    if let Ok(s) = urlencoding::decode(v) {
                        *self.0.lock().unwrap() = Some(s.to_string());
                    }
                }
            }
        }
        Ok(response)
    }
}

pub async fn accept_loop(listener: TcpListener, manager: Arc<MirrorManager>) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                let m = manager.clone();
                tokio::spawn(async move {
                    let _ = handle_conn(stream, m).await;
                });
            }
            Err(_) => tokio::time::sleep(std::time::Duration::from_millis(50)).await,
        }
    }
}

async fn handle_conn(
    stream: TcpStream,
    manager: Arc<MirrorManager>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let _ = stream.set_nodelay(true);
    let slot = Arc::new(Mutex::new(None::<String>));
    let mut ws = match tokio_tungstenite::accept_hdr_async(stream, Cb(slot.clone())).await {
        Ok(w) => w,
        Err(_) => return Ok(()),
    };
    let serial = slot.lock().unwrap().clone().unwrap_or_default();
    if serial.is_empty() {
        let _ = ws.close(None).await;
        return Ok(());
    }
    let session = manager.get_or_start(&serial).await;
    let (id, mut rx) = session.subscribe().await;
    loop {
        tokio::select! {
            msg = rx.recv() => {
                match msg {
                    Some(ServerMsg::Text(t)) => {
                        if ws.send(Message::Text(t.into())).await.is_err() { break; }
                    }
                    Some(ServerMsg::Bin(b)) => {
                        if ws.send(Message::Binary(b.into())).await.is_err() { break; }
                    }
                    None => { let _ = ws.close(None).await; break; }
                }
            }
            inc = ws.next() => {
                match inc {
                    None => break,
                    Some(Err(_)) => break,
                    Some(Ok(Message::Close(_))) => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }
    drop(rx);
    session.unsubscribe(id).await;
    manager.maybe_stop(&serial, 2000).await;
    Ok(())
}