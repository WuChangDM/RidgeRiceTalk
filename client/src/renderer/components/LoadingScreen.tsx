export default function LoadingScreen() {
  return (
    <div className="loading-screen">
      <div className="spinner" />
      <div style={{ color: 'var(--text-secondary)', fontSize: 14 }}>正在连接服务器...</div>
    </div>
  )
}
