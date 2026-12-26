# -*- coding: utf-8 -*-
; Narrow replacement of the x64 archive extraction hook. The stock installer still owns
; elevation, upgrade detection, the differential cache, shortcuts and the signed uninstaller.
!ifndef APP_64
  !error "Apsis expects an x64 NSIS payload"
!endif
!if "${COMPRESSION_METHOD}" != "7z"
  !error "Apsis requires a 7z payload"
!endif
!ifmacrodef customFiles_x64
  !error "All resources must be in the verified archive"
!endif

!macro extractEmbeddedAppPackage
  !define APSIS_STAGED_EXTRACTION
  !ifdef COMPRESS
    SetCompress off
  !endif
  File "/oname=$PLUGINSDIR\app-64.7z" "${APP_64}"
  !ifdef COMPRESS
    SetCompress "${COMPRESS}"
  !endif
  Call ApsisExtract
!macroend
