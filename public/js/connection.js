// Dashboard globals: $, DevDock, DevDockViews, notify, renderActiveView.
function createDashboardConnection({ onPorts, onTerminal, onUpdate }) {
    let ws = null;

    function handleSourceData(m) {
      DevDock.sourceData[m.id] = m.data;
      // k8s data belongs to the Containers tab's Kubernetes mode
      if (m.id === DevDock.tab || m.id === 'k8s' && DevDock.tab === 'containers' && DevDockViews.containers?.k8sMode()) renderActiveView(true);
      document.dispatchEvent(new CustomEvent('devdock:source', { detail: m.id }));
    }

    function connectWebSocket() {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${location.host}`);
      ws.onopen = () => { $('offlineBadge').style.display = 'none'; };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === 'ports') onPorts(data, true);
          if (data.type === 'source') handleSourceData(data);
          if (data.type?.startsWith('term-')) onTerminal(data);
          if (data.type === 'update') onUpdate(data);
          if (data.type === 'reaped') {
            const ports = data.reaped.map(r => ':' + r.port).join(', ');
            notify('Idle servers stopped', `Auto-killed ${data.reaped.length}: ${ports}`);
          }
        } catch {}
      };

      ws.onclose = () => {
        $('offlineBadge').style.display = '';
        // Reconnect after 2s
        setTimeout(connectWebSocket, 2000);
      };

      ws.onerror = () => ws.close();
    }

    const isConnected = () => ws !== null && ws.readyState === WebSocket.OPEN;

    return {
      connectWebSocket,
      handleSourceData,
      isConnected,
      send(message) {
        if (isConnected()) ws.send(JSON.stringify(message));
      },
    };
}
