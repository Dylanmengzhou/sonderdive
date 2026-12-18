"""Write Finder icon positions without opening Finder or requesting Automation."""
from pathlib import Path
import sys

from ds_store import DSStore

volume = Path(sys.argv[1]).resolve()
with DSStore.open(str(volume / '.DS_Store'), 'w+') as db:
    db['.']['bwsp'] = {
        'WindowBounds': '{{280, 200}, {476, 272}}',
        'ShowSidebar': False, 'ShowStatusBar': False, 'ShowTabView': False,
        'ShowToolbar': False, 'ShowPathbar': False, 'ContainerShowSidebar': False,
    }
    db['.']['vSrn'] = ('long', 1)
    db['.']['icvl'] = ('type', b'icnv')
    db['.']['icvp'] = {
        'viewOptionsVersion': 1, 'arrangeBy': 'none', 'labelOnBottom': True,
        'showIconPreview': True, 'showItemInfo': False, 'iconSize': 112.0,
        'textSize': 14.0, 'gridSpacing': 100.0, 'gridOffsetX': 0.0, 'gridOffsetY': 0.0,
        'scrollPositionX': 0.0, 'scrollPositionY': 0.0,
        'backgroundType': 0, 'backgroundColorRed': 1.0, 'backgroundColorGreen': 1.0, 'backgroundColorBlue': 1.0,
    }
    db['Terra.app']['Iloc'] = (119, 105)
    db['Applications']['Iloc'] = (357, 105)
