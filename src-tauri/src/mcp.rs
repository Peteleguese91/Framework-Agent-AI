use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub endpoint: String,
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct McpTool {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(rename = "inputSchema", default)]
    pub input_schema: Value,
}

fn endpoint(config: &McpServerConfig) -> Result<Url, String> {
    let url = Url::parse(&config.endpoint).map_err(|_| "Invalid MCP endpoint")?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("MCP endpoint must not embed credentials".into());
    }
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1"));
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return Err("MCP requires HTTPS, except loopback HTTP".into());
    }
    Ok(url)
}

async fn rpc(config: &McpServerConfig, method: &str, params: Value) -> Result<Value, String> {
    let response = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?
        .post(endpoint(config)?)
        .json(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "MCP server returned HTTP {}",
            response.status().as_u16()
        ));
    }
    let value: Value = response
        .json()
        .await
        .map_err(|_| "MCP response is not JSON")?;
    if let Some(error) = value.get("error") {
        return Err(format!(
            "MCP error: {}",
            error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
        ));
    }
    value
        .get("result")
        .cloned()
        .ok_or_else(|| "MCP response has no result".into())
}

#[tauri::command]
pub async fn mcp_list_tools(config: McpServerConfig) -> Result<Vec<McpTool>, String> {
    let result = rpc(&config, "tools/list", json!({})).await?;
    serde_json::from_value(result.get("tools").cloned().unwrap_or_else(|| json!([])))
        .map_err(|_| "Invalid MCP tools list".into())
}

#[tauri::command]
pub async fn mcp_call_tool(
    config: McpServerConfig,
    name: String,
    arguments: Value,
) -> Result<Value, String> {
    if name.is_empty()
        || name.len() > 128
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c))
    {
        return Err("Invalid MCP tool name".into());
    }
    rpc(
        &config,
        "tools/call",
        json!({"name":name,"arguments":arguments}),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
    };
    #[test]
    fn endpoint_policy_blocks_insecure_remote_and_credentials() {
        assert!(endpoint(&McpServerConfig {
            endpoint: "http://127.0.0.1:3000/mcp".into()
        })
        .is_ok());
        assert!(endpoint(&McpServerConfig {
            endpoint: "http://example.com/mcp".into()
        })
        .is_err());
        assert!(endpoint(&McpServerConfig {
            endpoint: "https://u:p@example.com/mcp".into()
        })
        .is_err());
    }

    #[test]
    fn lists_tools_from_http_fixture() {
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let listener=TcpListener::bind("127.0.0.1:0").unwrap(); let addr=listener.local_addr().unwrap();
            let server=thread::spawn(move || { let (mut socket,_)=listener.accept().unwrap(); let mut buf=[0u8;4096]; let n=socket.read(&mut buf).unwrap(); let request=String::from_utf8_lossy(&buf[..n]); assert!(request.contains("tools/list")); let body=r#"{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"echo","description":"Echo","inputSchema":{"type":"object"}}]}}"#; write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body).unwrap(); });
            let tools=mcp_list_tools(McpServerConfig{endpoint:format!("http://{addr}/mcp")}).await.unwrap(); assert_eq!(tools[0].name,"echo"); server.join().unwrap();
        });
    }
}
