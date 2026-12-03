!define MUI_CUSTOMFUNCTION_GUIINIT KadrInstallLocation

Function KadrInstallLocation
  ReadRegStr $0 HKCU "Software\github\Кадр" ""
  ${If} $0 != ""
  ${AndIf} $INSTDIR == $0
  ${AndIfNot} ${FileExists} "$INSTDIR\Kadr.exe"
    StrCpy $INSTDIR "$LOCALAPPDATA\Кадр"
  ${EndIf}
FunctionEnd

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode != 1
    ReadRegStr $0 SHCTX "${MANUPRODUCTKEY}" ""
    ${If} $0 == $INSTDIR
      DeleteRegValue SHCTX "${MANUPRODUCTKEY}" ""
    ${EndIf}
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "io.github.tchme.shotmark"
    ${If} $0 == '$\"$INSTDIR\Kadr.exe$\" --background'
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "io.github.tchme.shotmark"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "io.github.tchme.shotmark"
    ${EndIf}
  ${EndIf}
!macroend
