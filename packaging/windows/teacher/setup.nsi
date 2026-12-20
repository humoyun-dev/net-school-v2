Unicode true
Name "NetSchool Teacher"
OutFile "NetSchool-Teacher-Setup.exe"
RequestExecutionLevel user
ShowInstDetails nevershow
AutoCloseWindow true
SetCompress off
SetDateSave off
Page instfiles

Section
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "NetSchool-Teacher.msi"
  ; MSI oynasi oddiy ishga tushirishda ko‘rinadi, /S jim rejimni tanlaydi.
  StrCpy $0 "/qb"
  IfSilent 0 +2
    StrCpy $0 "/qn"
  ClearErrors
  ExecWait '"$SYSDIR\msiexec.exe" /i "$PLUGINSDIR\NetSchool-Teacher.msi" $0 /norestart' $1
  IfErrors 0 +2
    StrCpy $1 1603
  SetErrorLevel $1
SectionEnd
