; 用户数据保护（都在 zhishi-backend/ 下）：
;   storage    解析出来的资料、插件、向量缓存
;   data       题库、笔记、登录态、多用户数据
;   config.yml 本机设置
;   tina.env   模型凭据
;
; 1) 安装/升级开始前（customInit，旧卸载器运行之前）把现有用户数据复制到安装目录之外的
;    $PLUGINSDIR\zhishi-data-backup；安装文件落盘后（customInstall）再复制回去。
;    —— 覆盖旧壳（无自动更新、卸载器会清空 $INSTDIR）手动安装新包、以及带 --updated
;       的静默升级；备份失败直接中止安装，绝不带着数据丢失风险继续。
; 2) 卸载时可选删除用户数据：默认保留；只有交互式卸载且用户明确选「是」才删。
;    静默卸载（/S）和升级时旧版卸载器回跑（--updated）都不允许弹窗 —— 弹窗会卡住
;    自动升级流程，而且升级数据已由 (1) 和主进程兜底。

!ifndef BUILD_UNINSTALLER
Var /GLOBAL zhishiDataBackupDir
Var /GLOBAL zhishiBackupFailed
Var /GLOBAL zhishiCopyResult

!macro _zhishiBackupTree NAME
  ${if} ${FileExists} "$INSTDIR\zhishi-backend\${NAME}\*.*"
    nsExec::ExecToLog '"$SYSDIR\xcopy.exe" /E /I /H /Y /Q "$INSTDIR\zhishi-backend\${NAME}" "$PLUGINSDIR\zhishi-data-backup\${NAME}"'
    Pop $zhishiCopyResult
    ${if} $zhishiCopyResult > 1
      StrCpy $zhishiBackupFailed "1"
    ${else}
      StrCpy $zhishiDataBackupDir "$PLUGINSDIR\zhishi-data-backup"
    ${endif}
  ${endif}
!macroend

!macro _zhishiBackupFile NAME
  ${if} ${FileExists} "$INSTDIR\zhishi-backend\${NAME}"
    ClearErrors
    CopyFiles /SILENT "$INSTDIR\zhishi-backend\${NAME}" "$PLUGINSDIR\zhishi-data-backup"
    ${If} ${Errors}
      StrCpy $zhishiBackupFailed "1"
    ${else}
      StrCpy $zhishiDataBackupDir "$PLUGINSDIR\zhishi-data-backup"
    ${endif}
  ${endif}
!macroend

!macro _zhishiRestoreTree NAME
  ${if} ${FileExists} "$zhishiDataBackupDir\${NAME}\*.*"
    nsExec::ExecToLog '"$SYSDIR\xcopy.exe" /E /I /H /Y /Q "$zhishiDataBackupDir\${NAME}" "$INSTDIR\zhishi-backend\${NAME}"'
    Pop $zhishiCopyResult
    ; xcopy 退出码 0 = 成功，1 = 没有文件可复制（空目录）；其余视为失败，写入安装日志
    ${if} $zhishiCopyResult > 1
      DetailPrint "zhishi data restore failed for ${NAME}: xcopy exit $zhishiCopyResult"
      SetErrorLevel 2
    ${endif}
  ${endif}
!macroend

!macro _zhishiRestoreFile NAME
  ${if} ${FileExists} "$zhishiDataBackupDir\${NAME}"
    Delete "$INSTDIR\zhishi-backend\${NAME}"
    CopyFiles /SILENT "$zhishiDataBackupDir\${NAME}" "$INSTDIR\zhishi-backend"
    ${If} ${Errors}
      DetailPrint "zhishi data restore failed for ${NAME}"
      SetErrorLevel 2
    ${endif}
  ${endif}
!macroend

!macro customInit
  StrCpy $zhishiDataBackupDir ""
  StrCpy $zhishiBackupFailed "0"
  InitPluginsDir
  CreateDirectory "$PLUGINSDIR\zhishi-data-backup"
  !insertmacro _zhishiBackupTree "storage"
  !insertmacro _zhishiBackupTree "data"
  !insertmacro _zhishiBackupFile "config.yml"
  !insertmacro _zhishiBackupFile "tina.env"
  ${if} $zhishiBackupFailed == "1"
    StrCpy $zhishiDataBackupDir ""
    ${IfNot} ${Silent}
      MessageBox MB_OK|MB_ICONSTOP "备份学习数据失败，已取消安装以避免数据丢失。$\r$\n请退出竹渐、确认磁盘可写后重试。"
    ${endif}
    SetErrorLevel 3
    Abort
  ${endif}
!macroend

!macro customInstall
  ${if} $zhishiDataBackupDir != ""
    DetailPrint "Restoring user data from $zhishiDataBackupDir"
    !insertmacro _zhishiRestoreTree "storage"
    !insertmacro _zhishiRestoreTree "data"
    !insertmacro _zhishiRestoreFile "config.yml"
    !insertmacro _zhishiRestoreFile "tina.env"
  ${endif}
!macroend
!endif

!macro customUnInstall
  ${if} ${isUpdated}
  ${orIf} ${Silent}
    Goto zhishiKeepData
  ${endif}
  MessageBox MB_YESNO|MB_ICONQUESTION \
    "是否同时删除知拾的学习数据（资料、题库、笔记、对话记录）？$\r$\n$\r$\n选择「否」会保留，重装后可以继续用。" \
    IDNO zhishiKeepData
  RMDir /r "$INSTDIR\zhishi-backend\storage"
  RMDir /r "$INSTDIR\zhishi-backend\data"
  zhishiKeepData:
!macroend
