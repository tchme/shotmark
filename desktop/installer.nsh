!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode != 1
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "io.github.tchme.shotmark"
    ${If} $0 == '$\"$INSTDIR\Kadr.exe$\" --background'
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "io.github.tchme.shotmark"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "io.github.tchme.shotmark"
    ${EndIf}
  ${EndIf}
!macroend
